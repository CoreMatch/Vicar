import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { PNG } from 'pngjs';
import { createBridge } from '../src/bridge.js';
import { createIntegration } from '../src/integration.js';
import { renderSkin } from '../src/skin-render.js';

const profile = 'a'.repeat(32);
const coreUUID = '1'.repeat(32);
const hash = 'b'.repeat(64);
const capeHash = 'c'.repeat(64);
const auth = token => ({ authorization: 'Bearer ' + token });

function redCape(width, height) {
  const cape = new PNG({ width, height });
  for (let i = 0; i < cape.data.length; i += 4) cape.data.set([255, 0, 0, 255], i);
  return PNG.sync.write(cape);
}

async function fixture(t) {
  let defaultProfile = profile;
  const png = new PNG({ width: 64, height: 64 });
  for (let i = 0; i < png.data.length; i += 4) png.data.set([36, 88, 170, 255], i);
  png.data[(20 * 64 + 54) * 4 + 3] = 0;
  const image = PNG.sync.write(png);
  const capeImage = redCape(33, 41);
  const requests = [];
  const overrides = new Map();
  const upstream = createServer((request, response) => {
    requests.push(request.url);
    const user = new Map([['Bearer alice', { uid: 1, username: 'Alice' }], ['Bearer eve', { uid: 2, username: 'Eve' }]])
      .get(request.headers.authorization);
    const json = (data, status = 200) => response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    if (overrides.has(request.url)) return json(...overrides.get(request.url));
    if (request.url === '/oauth/token' && request.headers.authorization === 'Basic ' + Buffer.from('vicar:secret').toString('base64')) {
      return json({ success: true, data: { access_token: 'service-token', expires_in: 60 } });
    }
    if (request.headers.authorization === 'Bearer service-token') {
      if (request.url === '/services/users/by-uid/1') return json({ success: true, data: { uuid: coreUUID } });
      if (request.url === '/admin/default-profile/' + coreUUID) {
        return json({ success: true, data: { profile: defaultProfile && { id: defaultProfile } } });
      }
    }
    if (request.url === '/user') return user ? json({ success: true, data: user }) : json({ success: false }, 401);
    if (request.url === '/player/profile') return user ? json({ success: true, data: { profile: { id: defaultProfile } } }) : json({ success: false }, 401);
    if (request.url.endsWith('/profile/' + defaultProfile)) {
      const value = Buffer.from(JSON.stringify({ textures: {
        SKIN: { url: 'https://other.invalid/textures/' + hash, metadata: { model: 'default' } },
        CAPE: { url: 'https://other.invalid/textures/' + capeHash },
      } })).toString('base64');
      return json({ properties: [{ name: 'textures', value }] });
    }
    if (request.url === '/textures/' + hash) return response.writeHead(200, { 'Content-Type': 'image/png' }).end(image);
    if (request.url === '/textures/' + capeHash) return response.writeHead(200, { 'Content-Type': 'image/png' }).end(capeImage);
    return json({}, 404);
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  const origin = `http://127.0.0.1:${upstream.address().port}`;
  const accounts = { armorialURL: origin, yggdrasilURL: origin, panelURL: 'https://armorial.example.test/vicar' };
  return { accounts, requests, image, capeImage, overrides, setDefaultProfile: id => { defaultProfile = id; } };
}

function harness(config, panelStatus = 'failed') {
  const sent = new Map();
  const media = new Map();
  const panels = new Map();
  let accept;
  let now = Date.now();
  const adapter = {
    name: 'qq', instance: 'app', ready: () => true, stop: async () => {},
    onMessage(fn) { accept = fn; },
    async send(group, text, id) { sent.set(id, { group, text }); return { status: 'delivered' }; },
    async sendPanel(group, panel, id) { panels.set(id, { group, ...panel }); return { status: panelStatus }; },
    async sendGIF(group, gif, id, caption) { media.set(id, { group, gif, caption }); return { status: 'failed' }; },
  };
  const groups = {
    community: { externalId: 'group', routes: {}, chat: { enabled: config.enableChat === true, token: 'relay' } },
    second: { externalId: 'another-group', routes: {} },
  };
  const app = createBridge({ config: { database: ':memory:', groups, services: {}, ...config }, adapter, tickMs: 10, clock: () => now });
  const post = (path, payload, token, headers) => app.inject({ method: 'POST', url: '/v1/' + path, payload, headers: { ...auth(token), ...headers } });
  function receive(id, content, sender = 'aliceQQ', group = 'group', mentioned = false) {
    accept({ id, sender, content, group, mentioned, plain: true, bot: false });
  }
  async function reply(id) {
    for (let attempt = 0; attempt < 300; attempt++) {
      const result = sent.get(id);
      if (result) {
        await delay(0);
        return result.text;
      }
      await delay(10);
    }
    assert.fail('Expected a QQ reply for ' + id);
  }
  async function bind() {
    receive('start', '/bb 绑定');
    const ticket = (await reply('start')).split('#')[1];
    assert.equal((await post('bindings/claim', { ticket }, 'invalid')).statusCode, 401);
    const alice = await post('bindings/claim', { ticket }, 'alice');
    const eve = await post('bindings/claim', { ticket }, 'eve');
    assert.equal(alice.statusCode, 200);
    assert.equal(eve.statusCode, 200);
    const { confirmation } = alice.json().data;
    receive('wrong-sender', '/vicar 确认 ' + confirmation, 'eveQQ');
    assert.match(await reply('wrong-sender'), /无效/u);
    receive('wrong-group', '/vicar 确认 ' + confirmation, 'aliceQQ', 'another-group');
    assert.match(await reply('wrong-group'), /无效|invalid or expired/u);
    now += 16_000;
    receive('confirm', '/vicar 确认 ' + confirmation);
    assert.match(await reply('confirm'), /绑定完成/u);
    assert.equal((await post('bindings/claim', { ticket }, 'alice')).statusCode, 404);
  }
  return { app, post, receive, reply, bind, sent, media, panels, advance: ms => { now += ms; } };
}

test('QQ help shows the group’s available actions and falls back to manual instructions after a rejection', async t => {
  const accounts = { panelURL: 'https://armorial.example.test/vicar' };
  const groups = {
    community: { externalId: 'group', routes: { 'mc.status': 'mc' }, chat: { enabled: true, token: 'relay' } },
    second: { externalId: 'another-group', routes: { 'ha.status': 'ha' } },
  };
  const bridge = harness({ accounts, groups });
  t.after(() => bridge.app.close());
  bridge.receive('plain', '菜单');
  bridge.receive('panel', '', 'aliceQQ', 'group', true);
  const fallback = await bridge.reply('panel');
  assert.match(fallback, /MC 状态 · 暂时无法取得服务状态[^\n]*\n绑定账号　\/vicar 绑定/u);
  assert.match(fallback, /\/vicar 私聊 玩家名[\s\S]*Minecraft 内发送 \/vicar qq 内容/u);
  const panel = bridge.panels.get('panel');
  assert.match(panel.markdown, /Vicar 操作面板/u);
  assert.match(panel.markdown, /MC 状态 · 暂时无法取得服务状态/u);
  assert.deepEqual(panel.rows.map(row => row.length), [3, 2]);
  const buttons = panel.rows.flat();
  assert.deepEqual(buttons.filter(button => button.enter).map(button => button.command), ['绑定', '皮肤']);
  assert.deepEqual(buttons.filter(button => button.enter === false).map(button => button.command), ['喊话 ', '私聊 ']);
  assert.deepEqual(buttons.map(button => button.id), ['bind', 'skin', 'shout', 'whisper', 'armorial']);
  assert.equal(buttons.at(-1).url, accounts.panelURL);
  assert.equal(bridge.sent.has('plain'), false);

  bridge.receive('other-menu', '/菜单', 'aliceQQ', 'another-group');
  const otherMenu = await bridge.reply('other-menu');
  assert.match(otherMenu, /HA 状态 · 暂时无法取得服务状态/u);
  assert.doesNotMatch(otherMenu, /MC 状态/u);
  assert.deepEqual(bridge.panels.get('other-menu').rows.flat().map(button => button.id),
    ['bind', 'skin', 'armorial']);

  const rich = harness({ accounts, groups }, 'delivered');
  rich.receive('rich', '/vicar 帮助');
  await rich.app.close();
  assert.deepEqual(rich.panels.get('rich').rows.flat().map(button => button.id), ['bind', 'skin', 'shout', 'whisper', 'armorial']);
  assert.equal(rich.sent.has('rich'), false);
});

test('QQ previews use the current default profile without requesting a new binding', async t => {
  const { accounts, requests, setDefaultProfile } = await fixture(t);
  const bridge = harness({ accounts: { ...accounts, profileLookup: { clientId: 'vicar', clientSecret: 'secret' } }, enableChat: true });
  t.after(() => bridge.app.close());
  const openPanel = async (id, sender, group) => {
    bridge.receive(id, '/vicar', sender, group);
    const text = await bridge.reply(id);
    return { text, buttons: bridge.panels.get(id).rows.flat() };
  };
  const start = async id => {
    bridge.receive(id, '/vicar 绑定');
    const message = await bridge.reply(id);
    assert.match(message, /生成 8 位绑定口令/u);
    return new URL(message.split('\n').at(-1)).hash.slice(1);
  };
  const claim = async ticket => {
    const response = await bridge.post('bindings/claim', { ticket, short_code: true }, 'alice');
    assert.equal(response.statusCode, 200);
    const data = response.json().data;
    assert.match(data.confirmation, /^[0-9]{8}$/u);
    assert.equal(data.username, 'Alice');
    assert.equal(typeof data.expires_at, 'string');
    return data;
  };

  const expiredTicket = await start('expired-start');
  const pendingPanel = await openPanel('pending-panel');
  const accountActions = ({ buttons }) => buttons.filter(button => ['bind', 'confirm', 'unlink'].includes(button.id));
  assert.deepEqual(accountActions(pendingPanel).map(button => button.id), ['confirm']);
  assert.equal(pendingPanel.buttons[0].command, '确认 ');
  assert.equal(pendingPanel.buttons[0].enter, false);
  assert.match(pendingPanel.text, /\/vicar 确认 8位绑定口令/u);
  for (const [id, sender, group] of [['other-user-panel', 'eveQQ', 'group'], ['other-group-panel', 'aliceQQ', 'another-group']]) {
    assert.deepEqual(accountActions(await openPanel(id, sender, group)).map(button => button.id), ['bind']);
  }
  const expired = await claim(expiredTicket);
  bridge.advance(600_000);
  bridge.receive('expired', '/vicar 确认 ' + expired.confirmation);
  assert.match(await bridge.reply('expired'), /过期/u);
  assert.deepEqual(accountActions(await openPanel('expired-panel')).map(button => button.id), ['bind']);

  const ticket = await start('start');
  const first = await claim(ticket);
  const current = await claim(ticket);
  assert.notEqual(first.confirmation, current.confirmation);
  assert.equal(first.expires_at, current.expires_at);
  assert.equal(Date.parse(current.expires_at) - Date.parse(expired.expires_at), 600_000);
  bridge.receive('plain', current.confirmation);
  bridge.receive('wrong-sender', current.confirmation, 'eveQQ', 'group', true);
  assert.match(await bridge.reply('wrong-sender'), /无效/u);
  assert.equal(bridge.sent.has('plain'), false);
  bridge.receive('wrong-group', current.confirmation, 'aliceQQ', 'another-group', true);
  assert.match(await bridge.reply('wrong-group'), /无效/u);
  bridge.advance(16_000);
  bridge.receive('replaced', '/vicar 确认 ' + first.confirmation);
  assert.match(await bridge.reply('replaced'), /无效/u);
  bridge.receive('confirm', current.confirmation, 'aliceQQ', 'group', true);
  assert.match(await bridge.reply('confirm'), /绑定完成/u);
  bridge.receive('replay', '/vicar 确认 ' + current.confirmation);
  assert.match(await bridge.reply('replay'), /无效/u);
  const boundPanel = await openPanel('bound-panel');
  assert.deepEqual(boundPanel.buttons.map(button => button.id), ['skin', 'shout', 'whisper', 'armorial']);
  assert.doesNotMatch(boundPanel.text, /解绑|解除绑定/u);
  assert.ok(requests.includes('/oauth/token'));
  assert.ok(!requests.includes('/admin/default-profile/' + coreUUID));
  bridge.advance(16_000);
  bridge.receive('preview-before-change', '/vicar 皮肤');
  await bridge.reply('preview-before-change');
  assert.ok(requests.includes('/sessionserver/session/minecraft/profile/' + profile));
  const updatedProfile = 'd'.repeat(32);
  setDefaultProfile(updatedProfile);
  bridge.receive('preview-after-change', '/vicar 皮肤');
  await bridge.reply('preview-after-change');
  assert.ok(requests.includes('/sessionserver/session/minecraft/profile/' + updatedProfile));
  assert.equal(requests.filter(path => path === '/oauth/token').length, 1);
  assert.equal(requests.filter(path => path === '/player/profile').length, 3);
  setDefaultProfile(null);
  bridge.receive('preview-no-profile', '/vicar 皮肤');
  assert.match(await bridge.reply('preview-no-profile'), /没有默认 Minecraft 角色/u);
  bridge.receive('bind-again', '/vicar 绑定');
  assert.match(await bridge.reply('bind-again'), /当前 QQ 已绑定/u);
  bridge.advance(16_000);
  const unlink = token => bridge.app.inject({ method: 'DELETE', url: '/v1/bindings/me', headers: auth(token) });
  assert.equal((await unlink('invalid')).statusCode, 401);
  assert.deepEqual((await unlink('eve')).json().data, { unlinked: false });
  assert.deepEqual((await unlink('alice')).json().data, { unlinked: true });
  assert.deepEqual((await unlink('alice')).json().data, { unlinked: false });
  assert.deepEqual(accountActions(await openPanel('unlinked-panel')).map(button => button.id), ['bind']);
});

test('verified QQ binding survives restart and previews render a looping GIF with a QQ-safe link', async t => {
  const { accounts, requests, image, capeImage } = await fixture(t);
  const root = await mkdtemp(join(tmpdir(), 'vicar-community-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = { accounts, database: join(root, 'bridge.sqlite') };
  const original = harness(config);
  try {
    await original.bind();
  } finally {
    await original.app.close();
  }
  const bridge = harness(config);
  t.after(() => bridge.app.close());

  bridge.receive('preview', '/vicar 皮肤');
  const link = (await bridge.reply('preview')).match(/https:\/\/[^\s]+/u)[0];
  assert.match(new URL(link).pathname, /^\/vicar\/v1\/skin-previews\//u);
  const media = bridge.media.get('preview');
  assert.equal(media.group, 'group');
  assert.equal(media.gif.subarray(0, 6).toString(), 'GIF89a');
  assert.ok(media.gif.includes(Buffer.from([11, ...Buffer.from('NETSCAPE2.0'), 3, 1, 0, 0])));
  assert.equal(media.gif.readUInt16LE(6), 128);
  assert.equal(media.gif.readUInt16LE(8), 144);
  assert.ok(requests.includes('/textures/' + hash));
  assert.ok(requests.includes('/textures/' + capeHash));
  const frameControl = media.gif.indexOf(Buffer.from([0x21, 0xf9, 4]));
  assert.ok(frameControl >= 0);
  assert.equal(media.gif.readUInt16LE(frameControl + 4), 16);
  assert.deepEqual(media.gif, Buffer.from(renderSkin(image, 'slim', capeImage)));
  const withoutCape = renderSkin(image, 'slim');
  assert.notDeepEqual(media.gif, Buffer.from(withoutCape));
  const legacyCape = renderSkin(image, 'slim', redCape(22, 17));
  assert.notDeepEqual(legacyCape, withoutCape);
  assert.deepEqual(renderSkin(image, 'slim', redCape(100, 50)), legacyCape);
  const wide = PNG.sync.read(image);
  wide.data[(20 * 64 + 54) * 4 + 3] = 255;
  const wideImage = PNG.sync.write(wide);
  assert.notDeepEqual(renderSkin(wideImage), renderSkin(wideImage, 'slim'));
  const preview = await bridge.app.inject({ url: new URL(link).pathname.replace('/vicar', '') });
  assert.equal(preview.headers['content-type'], 'image/gif');
  assert.deepEqual(preview.rawPayload, media.gif);
  bridge.advance(601_000);
  assert.equal((await bridge.app.inject({ url: new URL(link).pathname.replace('/vicar', '') })).statusCode, 404);

  bridge.receive('unlink', '/vicar 解绑');
  assert.match(await bridge.reply('unlink'), /已解除/u);
  bridge.receive('after-unlink', '/vicar 皮肤');
  assert.match(await bridge.reply('after-unlink'), /先发送/u);
});

test('QQ skin commands distinguish an unset skin from failures reading or generating a preview', async t => {
  const { accounts, overrides, requests } = await fixture(t);
  const bridge = harness({ accounts: { ...accounts, profileLookup: { clientId: 'vicar', clientSecret: 'secret' } } });
  t.after(() => bridge.app.close());
  await bridge.bind();

  const sessionPath = '/sessionserver/session/minecraft/profile/' + profile;
  const skinPath = '/textures/' + hash;
  const send = async (id, expected, command = '/vicar 皮肤') => {
    bridge.advance(16_000);
    bridge.receive(id, command);
    assert.match(await bridge.reply(id), expected);
    assert.equal(bridge.media.has(id), false);
  };

  overrides.set(sessionPath, [{ id: profile, properties: [{ name: 'uploadableTextures', value: 'skin,cape' }] }]);
  await send('no-skin', /默认 Minecraft 角色还没有设置皮肤。请先在 Armorial 设置皮肤/u);
  const capeOnly = Buffer.from(JSON.stringify({ textures: { CAPE: { url: 'https://other.invalid/textures/' + capeHash } } })).toString('base64');
  overrides.set(sessionPath, [{ id: profile, properties: [{ name: 'textures', value: capeOnly }] }]);
  await send('cape-only', /还没有设置皮肤/u, '/vicar 同步');
  assert.equal(requests.some(path => path.startsWith('/textures/')), false);

  overrides.set(sessionPath, [{}, 404]);
  await send('missing-profile', /找不到 Minecraft 角色/u);
  overrides.set(sessionPath, [{ properties: [{ name: 'textures', value: 'bad' }] }]);
  await send('invalid-properties', /无法读取 Minecraft 角色的皮肤资料/u);
  overrides.delete(sessionPath);
  overrides.set(skinPath, [{}, 404]);
  await send('missing-texture', /材质文件已找不到/u);
  overrides.set(skinPath, [{}]);
  await send('invalid-texture', /无法生成旋转皮肤预览/u);
  overrides.set('/admin/default-profile/' + coreUUID, [{}, 503]);
  await send('default-profile-unavailable', /无法查询 Armorial 的默认 Minecraft 角色/u);
});

test('QQ replies follow the linked account locale and fall back to the destination locale', async t => {
  const { accounts, overrides, requests } = await fixture(t);
  const integration = createIntegration({
    config: { role: 'mc', database: ':memory:', destination: 'community', commandToken: 'command' },
    checks: [{ id: 'mc.health', interval: 30_000, probe: async () => ({ ok: true, online: 3 }) }],
  });
  t.after(() => integration.close());
  const url = await integration.listen({ port: 0, host: '127.0.0.1' });
  const bridge = harness({
    source: 'urn:vicar:locale-test',
    accounts: { ...accounts, profileLookup: { clientId: 'vicar', clientSecret: 'secret' } },
    services: { mc: { commandURL: url + '/v1/commands', commandToken: 'command' } },
    groups: {
      community: { externalId: 'group', routes: { 'mc.status': 'mc' } },
      second: { externalId: 'another-group', routes: {}, locale: 'en' },
    },
  });
  t.after(() => bridge.app.close());
  await bridge.bind();
  const identityPath = '/services/users/by-uid/1';
  const before = requests.filter(path => path === identityPath).length;
  overrides.set(identityPath, [{ success: true, data: { uuid: coreUUID, locale: 'en' } }]);
  overrides.set('/sessionserver/session/minecraft/profile/' + profile, [{ id: profile, properties: [] }]);
  bridge.advance(31_000);
  bridge.receive('en-help', '/vicar help');
  assert.match(await bridge.reply('en-help'), /Vicar command menu/u);
  assert.equal(bridge.panels.get('en-help').rows.flat().find(button => button.id === 'skin').command, 'skin');
  bridge.receive('en-skin', '/vicar 皮肤');
  assert.match(await bridge.reply('en-skin'), /has no skin set/u);
  bridge.receive('en-status', '/mc status');
  assert.match(await bridge.reply('en-status'), /Minecraft server entry point/u);
  assert.equal(requests.filter(path => path === identityPath).length, before + 1);

  overrides.set(identityPath, [{ success: true, data: { uuid: coreUUID, locale: 'zh-CN' } }]);
  bridge.advance(31_000);
  bridge.receive('zh-skin', '/vicar skin', 'aliceQQ', 'another-group');
  assert.match(await bridge.reply('zh-skin'), /还没有设置皮肤/u);
  overrides.set(identityPath, [{}, 503]);
  bridge.advance(31_000);
  bridge.receive('fallback-bound', '/vicar help', 'aliceQQ', 'another-group');
  assert.match(await bridge.reply('fallback-bound'), /Vicar command menu/u);
  bridge.receive('fallback-guest', '/vicar skin', 'eveQQ', 'another-group');
  assert.match(await bridge.reply('fallback-guest'), /Link your Armorial account/u);
});

test('chat is opt-in, QQ commands require a slash or an @, and whispers are scoped to the bound user and one player', async t => {
  const { accounts } = await fixture(t);
  const off = harness({ accounts });
  try {
    off.receive('off', '/vicar 喊话 打招呼');
    assert.match(await off.reply('off'), /未开启/u);
    assert.equal((await off.post('chat/community/messages', { player: 'Player', text: 'hi' }, 'relay')).statusCode, 404);
  } finally {
    await off.app.close();
  }

  const bridge = harness({ accounts, enableChat: true });
  t.after(() => bridge.app.close());
  await bridge.bind();
  const poll = (players = ['Player', 'Other']) => bridge.post('chat/community/deliveries', { players }, 'relay');
  const inbox = async players => (await poll(players)).json().data.messages;
  assert.equal((await bridge.post('chat/second/deliveries', { players: [] }, 'relay')).statusCode, 401);
  assert.equal((await bridge.post('chat/community/deliveries', { players: [] }, 'wrong')).statusCode, 401);
  await poll();
  bridge.receive('normal', '喊话 不应转发');
  bridge.receive('shout', '喊话 你好', 'aliceQQ', 'group', true);
  bridge.receive('shout', '/vicar 喊话 你好');
  await bridge.reply('shout');
  const [shout] = await inbox();
  assert.deepEqual({ ...shout, id: undefined }, { id: undefined, sender: 'Alice', text: '你好', target: null });
  assert.deepEqual(await inbox(), []);
  assert.equal(bridge.sent.has('normal'), false);

  bridge.receive('whisper-public', '/vicar 私聊 Player 不应转发的内容');
  assert.match(await bridge.reply('whisper-public'), /用法/u);
  assert.deepEqual(await inbox(), []);
  bridge.advance(16_000);
  await poll();
  bridge.receive('whisper', '/vicar 私聊 Player');
  const ticket = (await bridge.reply('whisper')).split('#whisper.')[1];
  assert.equal((await bridge.post('chat/whispers', { ticket, text: '私聊正文' }, 'eve')).statusCode, 403);
  await poll(['Other']);
  assert.equal((await bridge.post('chat/whispers', { ticket, text: '私聊正文' }, 'alice')).statusCode, 409);
  await poll();
  assert.equal((await bridge.post('chat/whispers', { ticket, text: '私聊正文' }, 'alice')).statusCode, 202);
  assert.equal((await bridge.post('chat/whispers', { ticket, text: '私聊正文' }, 'alice')).statusCode, 404);
  const [whisper] = await inbox();
  assert.deepEqual({ ...whisper, id: undefined }, { id: undefined, sender: 'Alice', text: '私聊正文', target: 'Player' });
  assert.ok([...bridge.sent.values()].every(message => !message.text.includes('私聊正文')));

  const message = { player: 'Player', text: '群里好' };
  const key = { 'idempotency-key': 'game-event' };
  const first = await bridge.post('chat/community/messages', message, 'relay', key);
  assert.equal(first.statusCode, 202);
  assert.equal((await bridge.post('chat/community/messages', message, 'relay', key)).statusCode, 200);
  assert.equal((await bridge.post('chat/community/messages', { ...message, text: '新消息' }, 'relay', key)).statusCode, 409);
  assert.equal(await bridge.reply(null), '[Minecraft] Player：群里好');
});
