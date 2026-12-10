import { QQBot } from '@tencent-connect/qqbot-nodejs';
import { ApiError } from '@tencent-connect/qqbot-nodejs/protocol';

const groupEvents = new Set(['GROUP_MESSAGE_CREATE', 'GROUP_AT_MESSAGE_CREATE']);

export function normalizeQQ(message) {
  if (message.kind !== 'group' || !groupEvents.has(message.rawEventType)) return null;
  const leading = message.content?.match?.(/^[ \t]*<@([^>]+)>[ \t]*/u);
  const selfMention = leading && message.mentions?.some(mention => mention.is_you === true
    && [mention.id, mention.member_openid].includes(leading[1]));
  return {
    group: message.groupOpenid, id: message.messageId, sender: message.senderId, bot: message.senderIsBot === true,
    plain: (message.msgType === undefined || message.msgType === 0) && !message.attachments?.length
      && !message.msgElements?.length && !message.raw?.ark_data,
    content: selfMention ? message.content.slice(leading[0].length) : message.content,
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
