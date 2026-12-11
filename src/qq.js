import { QQBot } from '@tencent-connect/qqbot-nodejs';
import { ApiError } from '@tencent-connect/qqbot-nodejs/protocol';
import { translate } from './i18n.js';

const groupEvents = new Set(['GROUP_MESSAGE_CREATE', 'GROUP_AT_MESSAGE_CREATE']);

export function normalizeQQ(message) {
  if (message.kind !== 'group' || !groupEvents.has(message.rawEventType)) return null;
  const leading = message.content?.match?.(/^[ \t]*<@!?([^>]+)>[ \t]*/u);
  const atEvent = message.rawEventType === 'GROUP_AT_MESSAGE_CREATE';
  // The dedicated @ event can omit structured mention metadata.
  const selfMention = leading && (message.mentions?.length
    ? message.mentions.some(mention => mention.is_you === true && [mention.id, mention.member_openid].includes(leading[1]))
    : atEvent);
  return {
    group: message.groupOpenid, id: message.messageId, sender: message.senderId, bot: message.senderIsBot === true,
    plain: (message.msgType === undefined || message.msgType === 0) && !message.attachments?.length
      && !message.msgElements?.length && !message.raw?.ark_data && !message.refMsgIdx,
    content: selfMention ? message.content.slice(leading[0].length) : (message.content ?? (atEvent ? '' : undefined)),
    mentioned: Boolean(selfMention || (atEvent && !leading)),
  };
}

export function createQQAdapter({ appId, appSecret }, report = () => {}) {
  const bot = new QQBot({ appId, appSecret, intents: 1 << 25, baseUrl: 'https://api.bot.qq.com' });
  let connected = false;
  bot.on('ready', () => { connected = true; report('ready'); });
  bot.on('resumed', () => { connected = true; report('resumed'); });
  bot.on('disconnected', () => { connected = false; report('disconnected'); });
  bot.on('error', error => { report(error.name); });

  return {
    name: 'qq', instance: appId,
    onMessage(listener) {
      bot.on('message', (_, message) => {
        const event = normalizeQQ(message);
        if (event) listener(event);
      });
    },
    ready: () => connected,
    start: () => bot.start(),
    stop: () => bot.stop(),
    async sendPanel(group, { markdown, rows, locale }, replyId) {
      const keyboardRows = rows.map(row => ({
        buttons: row.map(({ id, label, command, enter, url }) => ({
          id,
          render_data: { label, visited_label: label, style: enter ? 1 : 0 },
          action: {
            ...(url ? { type: 0, data: url } : { type: 2, data: command, enter }),
            permission: { type: 2 },
            unsupport_tips: url ?? translate(locale, 'manualCommand', { command: command.trim() }),
          },
        })),
      }));
      try {
        await bot.api.post(`/v2/groups/${encodeURIComponent(group)}/messages`, {
          msg_type: 2, markdown: { content: markdown }, keyboard: { content: { rows: keyboardRows } },
          msg_id: replyId, msg_seq: 1,
        });
        return { status: 'delivered' };
      } catch (error) {
        return deliveryError(error);
      }
    },
    async sendGIF(group, gif, replyId, content) {
      try {
        await bot.sendImage({ scope: 'group', targetId: group, msgId: replyId }, { buffer: gif }, { content });
        return { status: 'delivered' };
      } catch (error) {
        return deliveryError(error);
      }
    },
    async send(group, text, replyId) {
      try {
        if (replyId) await bot.api.post(`/v2/groups/${encodeURIComponent(group)}/messages`, { content: text, msg_type: 0, msg_id: replyId, msg_seq: 1 });
        else await bot.sendText({ scope: 'group', targetId: group }, text);
        return { status: 'delivered' };
      } catch (error) {
        return deliveryError(error);
      }
    },
  };
}

function deliveryError(error) {
  if (!(error instanceof ApiError)) return { status: 'unknown', code: 'delivery_unknown' };
  if (error.httpStatus === 429 || error.bizCode === 22009) return { status: 'retry', code: 'delivery_rate_limited' };
  if (error.httpStatus === 401 || error.httpStatus === 403) return { status: 'failed', code: 'delivery_denied' };
  if (error.httpStatus >= 400 && error.httpStatus < 500 && error.httpStatus !== 408) return { status: 'failed', code: 'delivery_rejected' };
  return { status: 'unknown', code: 'delivery_unknown' };
}
