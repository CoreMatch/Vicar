import { randomBytes } from 'node:crypto';
import { createAccounts, shortBindingCodePattern } from './accounts.js';
import { createChat } from './chat.js';
import { statusCommands } from './commands.js';
import { failure, fingerprint } from './http.js';
import { createSkins } from './skins.js';

const commandPattern = /^(?:(?:vicar|bb)(?:[ \t]+|$))?(?:([^ \t]+)(?:[ \t]+(.+))?)?$/u;
const commands = new Set(['帮助', '菜单', '绑定', '同步', '确认', '解绑', '皮肤', '喊话', '私聊']);
const legacyCodePattern = /^[A-Za-z0-9_-]{16}$/u;
const previewID = /^[A-Za-z0-9_-]{32}$/u;

function panel(accountConfig, group, bound, pending) {
  const buttons = statusCommands.filter(({ id }) => Object.hasOwn(group.routes, id))
    .map(button => ({ ...button, enter: true, usage: '/' + button.command }));
  const chat = accountConfig && group.chat?.enabled;
  const hints = [];
  if (pending && !bound) {
    buttons.push({ id: 'confirm', label: '提交口令', command: '确认 ', enter: false, usage: '/vicar 确认 8位绑定口令' });
    hints.push('打开刚收到的链接，在网页生成 8 位口令后提交。可发送 /vicar 绑定 重新获取链接。');
  } else if (bound) {
    buttons.push({ id: 'unlink', label: '解除绑定', command: '解绑', enter: false, usage: '/vicar 解绑' });
  } else if (accountConfig) {
    buttons.push({ id: 'bind', label: '绑定账号', command: '绑定', enter: true, usage: '/vicar 绑定' });
  }
  if (accountConfig) buttons.push({ id: 'skin', label: '旋转皮肤', command: '皮肤', enter: true, usage: '/vicar 皮肤' });
  if (chat) buttons.push(
    { id: 'shout', label: '游戏喊话', command: '喊话 ', enter: false, usage: '/vicar 喊话 内容' },
    { id: 'whisper', label: '游戏私聊', command: '私聊 ', enter: false, usage: '/vicar 私聊 玩家名' },
  );
  if (accountConfig) buttons.push({ id: 'armorial', label: '网页面板', url: accountConfig.panelURL, usage: accountConfig.panelURL });

  const rows = [];
  for (let index = 0; index < buttons.length; index += 3) rows.push(buttons.slice(index, index + 3));
  const title = 'Vicar 操作面板';
  const hint = '发送 /vicar，或只 @机器人，即可打开面板。';
  if (accountConfig && !bound) hints.push(chat ? '完成绑定后可预览皮肤、喊话和私聊。' : '完成绑定后可预览皮肤。');
  if (chat) hints.push('喊话填写内容。私聊填写玩家名，正文在网页发送。');
  if (chat) hints.push('Minecraft 内发送 /vicar qq 内容可向本群喊话。');
  return {
    kind: 'panel',
    markdown: [`**${title}**`, '点选下方按钮。', ...hints].join('\n\n'),
    text: [title, hint, ...buttons.map(button => `${button.label}　${button.usage}`), ...hints].join('\n'),
    rows,
  };
}

export function createCommunity({ app, db, config, groups, adapter, clock, submit, statusData }) {
  const accountConfig = config.accounts;
  const options = { app, db, clock, instance: adapter.instance };
  const accounts = createAccounts({ ...options, config: accountConfig });
  const chat = createChat({ ...options, groups, accounts, accountConfig, submit, statusData });
  const skins = accountConfig && createSkins(accountConfig, app.log);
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
    if (command === '帮助' || command === '菜单') {
      const bound = accounts?.get(event.sender);
      const pending = accounts?.hasPending(event.sender, destination);
      return panel(accountConfig, group, bound, pending);
    }
    if (chat && group.chat?.enabled && ['喊话', '私聊'].includes(command)) {
      const bound = accounts.get(event.sender);
      if (!bound) return '请先发送 /vicar 绑定。';
      return command === '喊话' ? chat.shout(destination, bound, args) : chat.whisper(destination, event.sender, bound, args);
    }
    if (['喊话', '私聊'].includes(command)) return '本群未开启 Minecraft 互喊。';
    if (!accounts) return '本群尚未配置 Armorial 绑定。';
    if (command === '绑定' && !args) return accounts.start(event.sender, destination);
    if (command === '确认') {
      if (shortBindingCodePattern.test(args) || legacyCodePattern.test(args)) return accounts.confirm(event.sender, destination, args);
      return '请发送 /vicar 确认 加上网页显示的 8 位口令。';
    }
    if (command === '解绑' && !args) {
      chat?.cancelWhisper(event.sender);
      return accounts.remove(event.sender);
    }
    if (!['皮肤', '同步'].includes(command) || args) return '请发送 /vicar 帮助 查看用法。';
    const bound = accounts.get(event.sender);
    if (!bound) return '请先发送 /vicar 绑定。';
    let profile;
    try {
      profile = await accounts.currentProfile(bound);
    } catch (error) {
      app.log.warn({ error_type: error.name }, 'Default Minecraft profile lookup failed');
      return '暂时无法查询 Armorial 的默认 Minecraft 角色，请稍后重试。';
    }
    if (!profile) return '当前 Armorial 账号没有默认 Minecraft 角色。请先在 Armorial 创建角色。';
    return skins.preview(profile);
  }

  async function reply(event, result) {
    if (typeof result === 'string') {
      await adapter.send(event.group, result, event.id);
      return;
    }
    if (result.kind === 'panel') {
      const delivered = result.rows.length ? await adapter.sendPanel?.(event.group, result, event.id) : undefined;
      if (!delivered || delivered.status === 'failed') await adapter.send(event.group, result.text, event.id);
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
    admit(event, destination, text) {
      const mentionedCode = event.mentioned && shortBindingCodePattern.test(text) ? text : null;
      const match = mentionedCode ? null : commandPattern.exec(text);
      const command = mentionedCode ? '确认' : match?.[1] ?? '帮助';
      if ((!mentionedCode && !match) || !commands.has(command)) return false;
      if (typeof event.sender !== 'string' || !event.sender || event.sender.length > 128 || event.content.length > 1024) return true;
      const sender = fingerprint(JSON.stringify([adapter.instance, event.sender]));
      const id = fingerprint(JSON.stringify([adapter.instance, event.group, event.id]));
      if (processing.size >= 8 || processing.has(sender) || recent.get(sender, clock() - 15_000).total >= 4
        || !see.run(id, sender, clock()).changes) return true;
      const args = mentionedCode ?? match?.[2]?.trim() ?? '';
      const task = execute(event, destination, command, args)
        .catch(error => {
          app.log.warn({ command, error_type: error.name }, 'Community command failed');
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
