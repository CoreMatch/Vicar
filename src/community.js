import { randomBytes } from 'node:crypto';
import { createAccounts, shortBindingCodePattern } from './accounts.js';
import { createChat } from './chat.js';
import { failure, fingerprint } from './http.js';
import { defaultLocale, message, translate } from './i18n.js';
import { createSkins } from './skins.js';

const commandPattern = /^(?:(?:vicar|bb)(?:[ \t]+|$))?(?:([^ \t]+)(?:[ \t]+(.+))?)?$/u;
const aliases = new Map([
  ['帮助', 'help'], ['菜单', 'help'], ['绑定', 'bind'], ['同步', 'skin'], ['确认', 'confirm'],
  ['解绑', 'unlink'], ['皮肤', 'skin'], ['喊话', 'shout'], ['私聊', 'whisper'],
  ['help', 'help'], ['menu', 'help'], ['bind', 'bind'], ['sync', 'skin'], ['confirm', 'confirm'],
  ['unlink', 'unlink'], ['skin', 'skin'], ['shout', 'shout'], ['whisper', 'whisper'],
]);
const legacyCodePattern = /^[A-Za-z0-9_-]{16}$/u;
const previewID = /^[A-Za-z0-9_-]{32}$/u;

function panel(accountConfig, group, bound, pending, locale, statuses) {
  const t = (key, values) => translate(locale, key, values);
  const buttons = [];
  const button = (id, label, chinese, enter, argument) => {
    const command = locale === 'en' ? id : chinese;
    return { id, label: t(label), command: argument ? command + ' ' : command, enter,
      usage: '/vicar ' + command + (argument ? ' ' + t(argument) : '') };
  };
  const chat = accountConfig && group.chat?.enabled;
  const hints = [];
  if (pending && !bound) {
    buttons.push(button('confirm', 'confirmLabel', '确认', false, 'codeArgument'));
    hints.push(t('pendingHint'));
  } else if (bound) {
    buttons.push(button('unlink', 'unlinkLabel', '解绑', false));
  } else if (accountConfig) {
    buttons.push(button('bind', 'bindLabel', '绑定', true));
  }
  if (accountConfig) buttons.push(button('skin', 'skinLabel', '皮肤', true));
  if (chat) buttons.push(
    button('shout', 'shoutLabel', '喊话', false, 'textArgument'),
    button('whisper', 'whisperLabel', '私聊', false, 'playerArgument'),
  );
  if (accountConfig) buttons.push({ id: 'armorial', label: t('webPanel'), url: accountConfig.panelURL, usage: accountConfig.panelURL });

  const rows = [];
  for (let index = 0; index < buttons.length; index += 3) rows.push(buttons.slice(index, index + 3));
  const title = t('panelTitle');
  if (accountConfig && !bound) hints.push(t(chat ? 'boundChatHint' : 'boundSkinHint'));
  if (chat) hints.push(t('chatHint'), t('relayHint'));
  const statusMarkdown = statuses.map(text => text.replace(/[\\`*_{}\[\]()#+.!|<>~&-]/gu, '\\$&'));
  return {
    kind: 'panel', locale,
    markdown: [`**${title}**`, ...statusMarkdown, ...(buttons.length ? [t('chooseButton')] : []), ...hints].join('\n\n'),
    text: [title, ...statuses, ...buttons.map(button => `${button.label}　${button.usage}`), ...hints].join('\n'),
    rows,
  };
}

export function createCommunity({ app, db, config, groups, adapter, clock, submit, statusData, panelStatuses }) {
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

  async function execute(event, destination, command, args, bound, locale) {
    const group = groups.get(destination);
    if (command === 'help') {
      const pending = accounts?.hasPending(event.sender, destination);
      const statuses = await panelStatuses(event, destination, locale);
      return panel(accountConfig, group, bound, pending, locale, statuses);
    }
    if (command === 'shout' || command === 'whisper') {
      if (!chat || !group.chat?.enabled) return message('chatDisabled');
      if (!bound) return message('bindFirst');
      return command === 'shout' ? chat.shout(destination, bound, args) : chat.whisper(destination, event.sender, bound, args);
    }
    if (!accounts) return message('bindingDisabled');
    if (command === 'bind' && !args) return accounts.start(event.sender, destination);
    if (command === 'confirm') {
      if (shortBindingCodePattern.test(args) || legacyCodePattern.test(args)) return accounts.confirm(event.sender, destination, args);
      return message('confirmUsage');
    }
    if (command === 'unlink' && !args) {
      chat?.cancelWhisper(event.sender);
      return accounts.remove(event.sender);
    }
    if (command !== 'skin' || args) return message('helpUsage');
    if (!bound) return message('bindFirst');
    let profile;
    try {
      profile = await accounts.currentProfile(bound);
    } catch (error) {
      app.log.warn({ error_type: error.name }, 'Default Minecraft profile lookup failed');
      return message('defaultProfileFailed');
    }
    if (!profile) return message('noDefaultProfile');
    return skins.preview(profile);
  }

  async function reply(event, result, locale) {
    if (result.kind === 'message') {
      await adapter.send(event.group, translate(locale, result.key, result.values), event.id);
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
    const caption = translate(locale, 'previewLink', { link });
    const delivered = await adapter.sendGIF?.(event.group, result.gif, event.id, caption);
    if (delivered?.status !== 'delivered') await adapter.send(event.group, caption, event.id);
  }

  return {
    async localeFor(sender, fallback) {
      const bound = typeof sender === 'string' && sender.length <= 128 ? accounts?.get(sender) : undefined;
      return await accounts?.preferredLocale(bound) ?? fallback;
    },
    admit(event, destination, text) {
      const mentionedCode = event.mentioned && shortBindingCodePattern.test(text) ? text : null;
      const match = mentionedCode ? null : commandPattern.exec(text);
      const command = mentionedCode ? 'confirm' : match && aliases.get(match[1] ?? '帮助');
      if (!command) return false;
      if (typeof event.sender !== 'string' || !event.sender || event.sender.length > 128 || event.content.length > 1024) return true;
      const sender = fingerprint(JSON.stringify([adapter.instance, event.sender]));
      const id = fingerprint(JSON.stringify([adapter.instance, event.group, event.id]));
      if (processing.size >= 8 || processing.has(sender) || recent.get(sender, clock() - 15_000).total >= 4
        || !see.run(id, sender, clock()).changes) return true;
      const args = mentionedCode ?? match?.[2]?.trim() ?? '';
      let locale = groups.get(destination).locale ?? defaultLocale;
      const task = Promise.resolve().then(async () => {
        const bound = accounts?.get(event.sender);
        locale = await accounts?.preferredLocale(bound) ?? locale;
        const result = await execute(event, destination, command, args, bound, locale);
        if (!bound && command === 'confirm') locale = await accounts?.preferredLocale(accounts.get(event.sender)) ?? locale;
        return result;
      })
        .catch(error => {
          app.log.warn({ command, error_type: error.name }, 'Community command failed');
          return message('commandFailed');
        })
        .then(result => reply(event, result, locale))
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
