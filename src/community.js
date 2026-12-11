import { randomBytes } from 'node:crypto';
import { createAccounts } from './accounts.js';
import { createChat } from './chat.js';
import { failure, fingerprint } from './http.js';
import { createSkins } from './skins.js';

const prefix = /^\/(?:vicar|bb)(?:[ \t]+([^ \t]+)(?:[ \t]+(.+))?)?$/u;
const commands = new Set(['帮助', '绑定', '确认', '解绑', '皮肤', '喊话', '私聊']);
const codePattern = /^[A-Za-z0-9_-]{16}$/u;
const previewID = /^[A-Za-z0-9_-]{32}$/u;

function instructions(accounts, chat) {
  const lines = ['Vicar 指令', '/vicar 帮助　打开指令面板'];
  if (accounts) lines.push('/vicar 绑定　登录 Armorial 并绑定 QQ', '/vicar 解绑　解除当前绑定', '/vicar 皮肤　查看旋转皮肤');
  if (chat) lines.push('/vicar 喊话 内容　发到 Minecraft', '/vicar 私聊 玩家名　打开网页输入私聊',
    'Minecraft 内：/vicar qq 内容　发到本群');
  else lines.push('本群未开启 Minecraft 互喊。');
  if (accounts) lines.push(accounts.panelURL);
  return lines.join('\n');
}

export function createCommunity({ app, db, config, groups, adapter, clock, submit, statusData }) {
  const accountConfig = config.accounts;
  const options = { app, db, clock, instance: adapter.instance };
  const accounts = createAccounts({ ...options, config: accountConfig });
  const chat = createChat({ ...options, groups, accounts, accountConfig, submit, statusData });
  const skins = accountConfig && createSkins(accountConfig);
  const processing = new Map();
  db.exec(`
    CREATE TABLE IF NOT EXISTS community_command (
      id TEXT PRIMARY KEY, sender TEXT NOT NULL, at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS community_command_sender ON community_command (sender,at);
    CREATE TABLE IF NOT EXISTS skin_preview (
      id TEXT PRIMARY KEY, gif BLOB NOT NULL, expires INTEGER NOT NULL
    );
  `);
  const see = db.prepare('INSERT OR IGNORE INTO community_command VALUES (?,?,?)');
  const recent = db.prepare('SELECT count(*) AS total FROM community_command WHERE sender=? AND at>?');
  const cleanupCommands = db.prepare('DELETE FROM community_command WHERE at<=?');
  const storePreview = db.prepare('INSERT INTO skin_preview VALUES (?,?,?)');
  const readPreview = db.prepare('SELECT gif FROM skin_preview WHERE id=? AND expires>?');
  const prunePreviews = db.prepare('DELETE FROM skin_preview WHERE expires<=?');
  const capPreviews = db.prepare('DELETE FROM skin_preview WHERE rowid IN (SELECT rowid FROM skin_preview ORDER BY rowid DESC LIMIT -1 OFFSET 96)');

  if (skins) app.get('/v1/skin-previews/:id.gif', (request, reply) => {
    const id = request.params.id;
    const preview = previewID.test(id) && readPreview.get(fingerprint(id), clock());
    if (!preview) return failure(reply, 404, 'route_not_found', 'Preview expired');
    return reply.header('Cache-Control', 'private, max-age=60').header('X-Content-Type-Options', 'nosniff')
      .type('image/gif').send(preview.gif);
  });

  async function execute(event, destination, command, args) {
    const group = groups.get(destination);
    if (command === '帮助') return instructions(accountConfig, group.chat?.enabled);
    if (chat && group.chat?.enabled && ['喊话', '私聊'].includes(command)) {
      const bound = accounts.get(event.sender);
      if (!bound) return '请先发送 /vicar 绑定。';
      return command === '喊话' ? chat.shout(destination, bound, args) : chat.whisper(destination, event.sender, bound, args);
    }
    if (['喊话', '私聊'].includes(command)) return '本群未开启 Minecraft 互喊。';
    if (!accounts) return '本群尚未配置 Armorial 绑定。';
    if (command === '绑定' && !args) return accounts.start(event.sender, destination);
    if (command === '确认' && codePattern.test(args)) return accounts.confirm(event.sender, destination, args);
    if (command === '解绑' && !args) {
      chat?.cancelWhisper(event.sender);
      return accounts.remove(event.sender);
    }
    if (command !== '皮肤' || args) return '请发送 /vicar 帮助 查看用法。';
    const bound = accounts.get(event.sender);
    if (!bound) return '请先发送 /vicar 绑定。';
    if (!bound.profile) return '绑定时没有 Minecraft 角色。创建角色后发送 /vicar 绑定 同步。';
    return skins.preview(bound.profile);
  }

  async function reply(event, result) {
    if (typeof result === 'string') {
      await adapter.send(event.group, result, event.id);
      return;
    }
    const id = randomBytes(24).toString('base64url');
    storePreview.run(fingerprint(id), result.gif, clock() + 10 * 60_000);
    capPreviews.run();
    const link = new URL(accountConfig.panelURL + '/v1/skin-previews/' + id + '.gif').href;
    const caption = '旋转皮肤 GIF：' + link;
    const delivered = await adapter.sendGIF?.(event.group, result.gif, event.id, caption);
    if (delivered?.status !== 'delivered') await adapter.send(event.group, caption, event.id);
  }

  return {
    admit(event, destination) {
      const match = prefix.exec(event.content.trim());
      if (!match || !commands.has(match[1] ?? '帮助')) return false;
      if (typeof event.sender !== 'string' || !event.sender || event.sender.length > 128 || event.content.length > 1024) return true;
      const sender = fingerprint(JSON.stringify([adapter.instance, event.sender]));
      const id = fingerprint(JSON.stringify([adapter.instance, event.group, event.id]));
      if (processing.size >= 8 || processing.has(sender) || recent.get(sender, clock() - 15_000).total >= 4
        || !see.run(id, sender, clock()).changes) return true;
      const task = execute(event, destination, match[1] ?? '帮助', match[2]?.trim() ?? '')
        .catch(error => {
          app.log.warn({ error_type: error.name }, 'Community command failed');
          return '暂时无法完成这条指令，请稍后再试。';
        })
        .then(result => reply(event, result))
        .catch(error => app.log.warn({ error_type: error.name }, 'Community reply failed'))
        .finally(() => processing.delete(sender));
      processing.set(sender, task);
      return true;
    },
    cleanup(now) {
      cleanupCommands.run(now - 24 * 60 * 60_000);
      prunePreviews.run(now);
      accounts?.cleanup(now);
      chat?.cleanup(now);
    },
    async close() {
      await Promise.allSettled(processing.values());
      skins?.close();
    },
  };
}
