import { randomBytes, randomInt } from 'node:crypto';
import { boundedJSON, failure, fingerprint, plainText, success } from './http.js';

const lifetime = 10 * 60_000;
const linkPattern = /^[A-Za-z0-9_-]{32}$/u;
const profilePattern = /^[a-f0-9]{32}$/u;
const bearerPattern = /^[A-Za-z0-9._~+/-]+=*$/u;
const randomCode = bytes => randomBytes(bytes).toString('base64url');
export const shortBindingCodePattern = /^[0-9]{8}$/u;
const shortProof = (id, code) => fingerprint(`binding:${id}:${code}`);

async function upstream(base, path, method, bearer) {
  const response = await fetch(base + path, {
    method, headers: { authorization: bearer }, redirect: 'error', signal: AbortSignal.timeout(4000),
  });
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel();
    return null;
  }
  const result = await boundedJSON(response);
  if (!response.ok || result?.success !== true) throw new Error('Account service request failed');
  return result.data;
}

export async function armorialUser(armorialURL, bearer) {
  if (typeof bearer !== 'string' || !/^Bearer [A-Za-z0-9._~+/-]+=*$/u.test(bearer)) return null;
  const user = await upstream(armorialURL, '/user', 'POST', bearer);
  return Number.isSafeInteger(user?.uid) && user.uid > 0 ? user : null;
}

export function createAccounts({ app, db, config, instance, clock }) {
  if (!config) return null;
  let profileToken;
  let tokenRequest;

  async function requestProfileToken() {
    const { clientId, clientSecret } = config.profileLookup;
    const response = await fetch(config.armorialURL + '/oauth/token', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(4000),
      headers: { authorization: 'Basic ' + Buffer.from(`${clientId}:${clientSecret}`).toString('base64') },
      body: new URLSearchParams({ grant_type: 'client_credentials', scope: 'ops.users.read' }),
    });
    const result = await boundedJSON(response);
    const { access_token: value, expires_in: seconds } = result?.data ?? {};
    if (!response.ok || result?.success !== true || typeof value !== 'string' || !bearerPattern.test(value)
      || !Number.isFinite(seconds) || seconds <= 0) throw new Error('Profile lookup credential unavailable');
    profileToken = { bearer: 'Bearer ' + value, expires: clock() + seconds * 1000 };
    return profileToken.bearer;
  }

  async function currentProfile(binding) {
    if (!config.profileLookup) return binding.profile;
    if (!profileToken || profileToken.expires <= clock() + 30_000) {
      tokenRequest ??= requestProfileToken().finally(() => { tokenRequest = undefined; });
      await tokenRequest;
    }
    const bearer = profileToken.bearer;
    const user = await upstream(config.armorialURL, `/services/users/by-uid/${binding.uid}`, 'GET', bearer);
    if (!profilePattern.test(user?.uuid)) throw new Error('Invalid Core user UUID');
    const result = await upstream(config.yggdrasilURL, `/admin/default-profile/${user.uuid}`, 'GET', bearer);
    if (result?.profile === null) return null;
    const id = result?.profile?.id;
    if (!profilePattern.test(id)) throw new Error('Invalid default profile');
    return id;
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS qq_binding (
      instance TEXT NOT NULL, sender TEXT NOT NULL, uid INTEGER NOT NULL,
      name TEXT NOT NULL, profile TEXT, PRIMARY KEY (instance,sender), UNIQUE(instance,uid)
    );
    CREATE TABLE IF NOT EXISTS qq_binding_request (
      id TEXT PRIMARY KEY, instance TEXT NOT NULL, sender TEXT NOT NULL,
      destination TEXT NOT NULL, expires INTEGER NOT NULL, UNIQUE(instance,sender)
    );
    CREATE TABLE IF NOT EXISTS qq_binding_candidate (
      request_id TEXT NOT NULL REFERENCES qq_binding_request(id) ON DELETE CASCADE,
      proof TEXT PRIMARY KEY, uid INTEGER NOT NULL, name TEXT NOT NULL, profile TEXT,
      UNIQUE(request_id,uid)
    );
  `);
  const bound = db.prepare('SELECT uid,name,profile FROM qq_binding WHERE instance=? AND sender=?');
  const owner = db.prepare('SELECT sender FROM qq_binding WHERE instance=? AND uid=?');
  const clearRequest = db.prepare('DELETE FROM qq_binding_request WHERE instance=? AND sender=?');
  const putRequest = db.prepare('INSERT INTO qq_binding_request VALUES (?,?,?,?,?)');
  const findRequest = db.prepare('SELECT * FROM qq_binding_request WHERE id=? AND instance=? AND expires>?');
  const findPending = db.prepare('SELECT id FROM qq_binding_request WHERE instance=? AND sender=? AND destination=? AND expires>?');
  const countCandidates = db.prepare('SELECT count(*) AS total FROM qq_binding_candidate WHERE request_id=? AND uid<>?');
  const findProof = db.prepare('SELECT 1 FROM qq_binding_candidate WHERE proof=?');
  const putCandidate = db.prepare(`INSERT INTO qq_binding_candidate VALUES (?,?,?,?,?)
    ON CONFLICT(request_id,uid) DO UPDATE SET proof=excluded.proof,name=excluded.name,profile=excluded.profile`);
  const getCandidate = db.prepare('SELECT uid,name,profile FROM qq_binding_candidate WHERE proof=? AND request_id=?');
  const saveBinding = db.prepare(`INSERT INTO qq_binding VALUES (?,?,?,?,?)
    ON CONFLICT(instance,sender) DO UPDATE SET uid=excluded.uid,name=excluded.name,profile=excluded.profile`);

  const saveCandidate = db.transaction((id, candidate, shortCode) => {
    const pending = findRequest.get(id, instance, clock());
    if (!pending) return null;
    if (countCandidates.get(id, candidate.uid).total >= 8) return null;
    let code, proof;
    do {
      code = shortCode ? String(randomInt(100_000_000)).padStart(8, '0') : randomCode(12);
      proof = shortCode ? shortProof(id, code) : fingerprint(code);
    } while (findProof.get(proof));
    putCandidate.run(id, proof, candidate.uid, candidate.name, candidate.profile);
    return { confirmation: code, username: candidate.name, ...(shortCode && { expires_at: new Date(pending.expires).toISOString() }) };
  });

  app.post('/v1/bindings/claim', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const { authorization } = request.headers;
    const body = request.body ?? {};
    const { ticket, short_code: shortCode = false } = body;
    if (typeof ticket !== 'string' || !linkPattern.test(ticket) || typeof shortCode !== 'boolean'
      || Object.keys(body).some(key => key !== 'ticket' && key !== 'short_code')) {
      return failure(reply, 400, 'invalid_request', 'Invalid binding link');
    }
    const id = fingerprint(ticket);
    if (!findRequest.get(id, instance, clock())) return failure(reply, 404, 'botbridge_binding_expired', 'Binding link expired');
    const user = await armorialUser(config.armorialURL, authorization);
    if (!user) {
      return failure(reply, 401, 'invalid_credentials', 'Sign in to Armorial');
    }
    const profileData = await upstream(config.yggdrasilURL, '/player/profile', 'GET', authorization);
    if (!profileData) return failure(reply, 401, 'invalid_credentials', 'Sign in to Armorial');
    const profile = profileData.profile?.id?.replaceAll('-', '').toLowerCase() ?? null;
    if (profile !== null && !profilePattern.test(profile)) throw new Error('Invalid game profile');
    const name = plainText(user.username);
    if (!name || /\n/u.test(name) || [...name].length > 64) throw new Error('Invalid account name');
    const result = saveCandidate(id, { uid: user.uid, name, profile }, shortCode);
    if (!result) return failure(reply, 404, 'botbridge_binding_expired', 'Get a new binding link');
    return success(reply, result);
  });

  return {
    get: sender => bound.get(instance, sender),
    currentProfile,
    hasPending: (sender, destination) => Boolean(findPending.get(instance, sender, destination, clock())),
    start: db.transaction((sender, destination) => {
      const existing = bound.get(instance, sender);
      if (existing) return '当前 QQ 已绑定 Armorial。发送 /vicar 皮肤 可预览默认角色。';
      clearRequest.run(instance, sender);
      const ticket = randomCode(24);
      putRequest.run(fingerprint(ticket), instance, sender, destination, clock() + lifetime);
      return `打开链接登录 Armorial，生成 8 位绑定口令。请在 10 分钟内回到本群 @Vicar 并发出口令，也可发送网页上的绑定指令：\n${config.panelURL}#${ticket}`;
    }),
    confirm: db.transaction((sender, destination, code) => {
      const pending = findPending.get(instance, sender, destination, clock());
      const candidate = pending && getCandidate.get(
        shortBindingCodePattern.test(code) ? shortProof(pending.id, code) : fingerprint(code), pending.id,
      );
      const existing = bound.get(instance, sender);
      if (!candidate) return existing ? '口令无效或已过期。当前 QQ 已绑定 Armorial。' : '口令无效或已过期。请发送 /vicar 绑定 重新开始。';
      if (existing && existing.uid !== candidate.uid) return '请先发送 /vicar 解绑，再绑定其他 Armorial 账号。';
      const previousOwner = owner.get(instance, candidate.uid);
      if (previousOwner && previousOwner.sender !== sender) return '该 Armorial 账号已绑定其他 QQ，请先用原 QQ 解绑。';
      saveBinding.run(instance, sender, candidate.uid, candidate.name, candidate.profile);
      clearRequest.run(instance, sender);
      return candidate.profile ? 'Armorial 绑定完成。发送 /vicar 皮肤 查看旋转预览。' : 'Armorial 绑定完成。创建 Minecraft 角色后即可预览皮肤。';
    }),
    remove: db.transaction(sender => {
      clearRequest.run(instance, sender);
      db.prepare('DELETE FROM qq_binding WHERE instance=? AND sender=?').run(instance, sender);
      return '已解除本 QQ 的 Armorial 绑定。';
    }),
    cleanup: now => db.prepare('DELETE FROM qq_binding_request WHERE expires<=?').run(now),
  };
}
