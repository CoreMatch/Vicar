import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { QQBot } from '@tencent-connect/qqbot-nodejs';
import { dispatchEvent } from '@tencent-connect/qqbot-nodejs/protocol';
import { createBridge } from '../src/bridge.js';
import { createIntegration } from '../src/integration.js';
import { createQQAdapter, normalizeQQ } from '../src/qq.js';

async function eventually(get, timeout = 3000) {
  const expires = Date.now() + timeout;
  while (Date.now() < expires) {
    const value = await get();
    if (value) return value;
    await delay(15);
  }
  assert.fail('Expected condition did not occur');
}

function qqStub(connected = true) {
  let listener;
  const sent = [];
  return {
    name: 'qq', instance: 'test-app', sent, stop: async () => {}, ready: () => connected,
    onMessage(handler) { listener = handler; },
    receive(id, content, overrides = {}, type = 'GROUP_MESSAGE_CREATE') {
      const event = dispatchEvent(type, { id, content, timestamp: '2026-12-11T00:00:00+08:00', group_openid: 'test-group',
        author: { member_openid: 'test-user', bot: false }, message_type: 0, ...overrides }, 'test-app');
      listener(normalizeQQ(event.msg));
    },
    async send(group, text, replyId) { sent.push({ group, text, replyId }); return { status: 'delivered' }; },
  };
}

function settings(database, mcURL, haURL) {
  return { database, source: 'urn:botbridge:test', groups: { community: { externalId: 'test-group', routes: { 'mc.status': 'mc', 'ha.status': 'ha' } } },
    services: {
      mc: { commandURL: `${mcURL}/v1/commands`, commandToken: 'mc-command', producerToken: 'mc-producer', destinations: ['community'] },
      ha: { commandURL: `${haURL}/v1/commands`, commandToken: 'ha-command', producerToken: 'ha-producer', destinations: ['community'] },
    } };
}

function submit(app, key, text, token = 'mc-producer', destination = 'community') {
  return app.inject({ method: 'POST', url: '/v1/messages', headers: { authorization: `Bearer ${token}`, 'idempotency-key': key },
    payload: { destination, text } });
}

const pathFor = id => `/v1/messages/${id}`;
const payloadFor = (app, id, token) => app.inject({ url: pathFor(id), headers: { authorization: `Bearer ${token}` } });

test('QQ panels use a passive Markdown reply with command and link buttons', async t => {
  const request = t.mock.method(QQBot.prototype, 'apiRequest', async () => ({}));
  const adapter = createQQAdapter({ appId: 'test-app', appSecret: 'test-secret' });
  const url = 'https://armorial.example.test/vicar';
  const result = await adapter.sendPanel('test-group', { markdown: '**Vicar**', rows: [[
    { id: 'skin', label: '旋转皮肤', command: '皮肤', enter: true },
    { id: 'shout', label: '游戏喊话', command: '喊话 ', enter: false },
    { id: 'web', label: '网页面板', url },
  ]] }, 'test-message');
  assert.equal(result.status, 'delivered');
  assert.equal(request.mock.callCount(), 1);
  const [method, path, body] = request.mock.calls[0].arguments;
  assert.equal(method, 'POST');
  assert.equal(path, '/v2/groups/test-group/messages');
  assert.equal(body.msg_type, 2);
  assert.equal(body.msg_id, 'test-message');
  assert.equal(body.msg_seq, 1);
  assert.deepEqual(body.markdown, { content: '**Vicar**' });
  assert.deepEqual(body.keyboard.content.rows[0].buttons.map(({ action }) => [action.type, action.data, action.enter]), [
    [2, '皮肤', true], [2, '喊话 ', false], [0, url, undefined],
  ]);
});

test('bare /vicar and QQ bot-only mentions open the same group panel', async t => {
  const bot = qqStub();
  const bridge = createBridge({ config: settings(':memory:', 'http://127.0.0.1:1', 'http://127.0.0.1:2'), adapter: bot });
  t.after(() => bridge.close());
  bot.receive('slash', '/vicar');
  await eventually(() => bot.sent.length === 1);
  bot.receive('mention', '<@bot> ', { mentions: [{ member_openid: 'bot', is_you: true }] });
  bot.receive('mention', undefined, {}, 'GROUP_AT_MESSAGE_CREATE');
  await eventually(() => bot.sent.length === 2);
  bot.receive('empty-not-mention', undefined);
  bot.receive('other-mention', '<@other>', { mentions: [{ member_openid: 'other', is_you: false }] });
  bot.receive('unknown', '/vicar unknown');
  bot.receive('missing-content', undefined, {}, 'GROUP_AT_MESSAGE_CREATE');
  await eventually(() => bot.sent.length === 3);
  assert.deepEqual(bot.sent.map(row => row.replyId), ['slash', 'mention', 'missing-content']);
  assert.match(bot.sent[0].text, /Vicar 操作面板\nMC 状态 · 暂时无法取得服务状态[^\n]*\nHA 状态 · 暂时无法取得服务状态/u);
  assert.equal(bot.sent[1].text, bot.sent[0].text);
  assert.equal(bot.sent[2].text, bot.sent[0].text);
});

test('QQ full-group fixtures route only exact commands with passive replies and durable active sends', async t => {
  const bot = qqStub();
  const mc = createIntegration({ config: { role: 'mc', database: ':memory:', destination: 'community', commandToken: 'mc-command' }, checks: [
    { id: 'mc.health', interval: 40, probe: async () => ({ ok: true, online: 0 }) },
  ], tickMs: 15 });
  const ha = createIntegration({ config: { role: 'ha', database: ':memory:', destination: 'community', commandToken: 'ha-command' },
    checks: ['armorial.health', 'profile.health', 'profile.smoke', 'join.health', 'join.smoke', 'skins.health', 'skins.smoke', 'compat.health', 'compat.smoke']
      .map(id => ({ id, interval: 55, probe: async () => ({ ok: true }) })), tickMs: 15 });
  const mcURL = await mc.listen({ port: 0, host: '127.0.0.1' });
  const haURL = await ha.listen({ port: 0, host: '127.0.0.1' });
  const bridge = createBridge({ config: settings(':memory:', mcURL, haURL), adapter: bot, tickMs: 10 });
  t.after(async () => { await bridge.close(); await Promise.all([mc.close(), ha.close()]); });

  await delay(110);
  bot.receive('conversation', '普通聊天');
  bot.receive('args', '/mc status now');
  bot.receive('quote', '/ha status', { message_type: 103 });
  bot.receive('wrong-group', '/mc status', { group_openid: 'unauthorized' });
  bot.receive('self', '/mc status', { author: { member_openid: 'self', bot: true } });
  bot.receive('wrong-at', '<@friend> /ha status', { mentions: [{ member_openid: 'friend', is_you: false }] });
  bot.receive('bare', 'mc status');
  bot.receive('wrong-at-only', '<@friend> ha status', { mentions: [{ member_openid: 'friend', is_you: false }] });
  bot.receive('at-other-first', '<@friend> ha status', { mentions: [{ member_openid: 'friend', is_you: false }] }, 'GROUP_AT_MESSAGE_CREATE');
  bot.receive('mc-1', '/mc status');
  bot.receive('ha-1', '<@bot> ha status', { mentions: [{ member_openid: 'bot', is_you: true }] });
  bot.receive('ha-1', '/ha status', {}, 'GROUP_AT_MESSAGE_CREATE');
  bot.receive('mc-at', '<@!bot> mc status', {}, 'GROUP_AT_MESSAGE_CREATE');
  bot.receive('ha-at', 'ha status', {}, 'GROUP_AT_MESSAGE_CREATE');
  await eventually(() => bot.sent.length === 4);
  assert.match(bot.sent.find(row => row.replyId === 'mc-1').text, /当前在线 0 人/u);
  assert.match(bot.sent.find(row => row.replyId === 'ha-1').text, /签发未验证.*档案查询正常.*进服查询正常/u);
  assert.match(bot.sent.find(row => row.replyId === 'mc-at').text, /当前在线 0 人/u);
  assert.match(bot.sent.find(row => row.replyId === 'ha-at').text, /档案查询正常/u);

  bot.receive('menu', '/vicar');
  const menu = await eventually(() => bot.sent.find(row => row.replyId === 'menu'));
  assert.match(menu.text, /Minecraft 入口可连接 · 当前在线 0 人[^\n]*\n[^\n]*游戏档案查询正常/u);

  const [first, same] = await Promise.all([submit(bridge, 'transition-1', 'Minecraft 入口暂不可连接'), submit(bridge, 'transition-1', ' Minecraft 入口暂不可连接 ')]);
  assert.deepEqual([first.statusCode, same.statusCode].sort(), [200, 202]);
  assert.equal(first.json().data.message_id, same.json().data.message_id);
  const id = first.json().data.message_id;
  assert.equal((await submit(bridge, 'transition-1', '另一条消息')).statusCode, 409);
  assert.equal((await submit(bridge, 'transition-2', '正常文本', 'wrong')).statusCode, 401);
  assert.equal((await submit(bridge, 'transition-2', '正常文本', 'mc-producer', 'wrong')).statusCode, 403);
  assert.equal((await submit(bridge, 'transition-2', '<qqbot-at-everyone />')).statusCode, 400);
  assert.equal((await payloadFor(bridge, id, 'ha-producer')).statusCode, 404);
  await eventually(async () => (await payloadFor(bridge, id, 'mc-producer')).json().data.status === 'delivered');
  assert.equal(bot.sent.length, 6);
  assert.deepEqual(bot.sent.at(-1), { group: 'test-group', text: 'Minecraft 入口暂不可连接', replyId: null });
});

test('A restart reports an interrupted send as unknown without sending again', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'vicar-test-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const database = join(workspace, 'bridge.sqlite');
  const config = settings(database, 'http://127.0.0.1:1', 'http://127.0.0.1:2');
  const offline = createBridge({ config, adapter: qqStub(false), tickMs: 10 });
  const accepted = await submit(offline, 'interrupted', '恢复通知');
  const id = accepted.json().data.message_id;
  await offline.close();
  const db = new Database(database);
  db.prepare("UPDATE work SET status='sending' WHERE id=?").run(id);
  db.close();

  const bot = qqStub();
  const online = createBridge({ config, adapter: bot, tickMs: 10 });
  t.after(() => online.close());
  const recovered = (await payloadFor(online, id, 'mc-producer')).json().data;
  assert.equal(recovered.status, 'unknown');
  assert.equal(recovered.failure_code, 'delivery_unknown');
  assert.equal((await submit(online, 'interrupted', '恢复通知')).json().data.message_id, id);
  await delay(30);
  assert.equal(bot.sent.length, 0);
});

test('HA still-live business failures and Minecraft reachability both produce quiet transitions', async t => {
  const bot = qqStub();
  let now = Date.parse('2026-12-11T00:00:00+08:00');
  const clock = () => now;
  const bridge = createBridge({ config: settings(':memory:', 'http://127.0.0.1:1', 'http://127.0.0.1:2'), adapter: bot, tickMs: 10, clock });
  const bridgeURL = await bridge.listen({ port: 0, host: '127.0.0.1' });
  let mcAvailable = true;
  let profileAvailable = true;
  let samples = 0;
  const mc = createIntegration({ config: { bridgeURL, role: 'mc', database: ':memory:', destination: 'community', producerToken: 'mc-producer' },
    checks: [{ id: 'mc.health', interval: 30_000, probe: async () => { samples++; return { ok: mcAvailable }; } }], tickMs: 10, clock });
  const ha = createIntegration({ config: { bridgeURL, role: 'ha', database: ':memory:', destination: 'community', locale: 'en', producerToken: 'ha-producer' },
    checks: ['armorial.health', 'profile.health', 'profile.smoke', 'join.health', 'join.smoke', 'skins.health', 'skins.smoke', 'compat.health', 'compat.smoke']
      .map(id => ({ id, interval: 30_000, probe: async () => ({ ok: id === 'profile.smoke' ? profileAvailable : true }) })), tickMs: 10, clock });
  t.after(async () => { await Promise.all([mc.close(), ha.close()]); await bridge.close(); });
  async function sample() {
    const count = samples;
    now += 30_000;
    await eventually(() => samples > count);
    await delay(25);
  }
  await sample();
  await sample();
  assert.equal(bot.sent.length, 0);
  mcAvailable = false;
  await sample();
  mcAvailable = true;
  await sample();
  assert.equal(bot.sent.length, 0);
  mcAvailable = false;
  profileAvailable = false;
  for (let index = 0; index < 5; index++) await sample();
  await eventually(() => bot.sent.length === 2);
  assert.ok(bot.sent.some(row => /Minecraft 入口不可用/u.test(row.text)));
  assert.ok(bot.sent.some(row => /HA status changed: Game profile lookup is degraded/u.test(row.text)));
  mcAvailable = true;
  profileAvailable = true;
  for (let index = 0; index < 5; index++) await sample();
  await eventually(() => bot.sent.length === 4);
  assert.ok(bot.sent.some(row => /Minecraft 入口已恢复/u.test(row.text)));
  assert.ok(bot.sent.some(row => /Game profile lookup has recovered/u.test(row.text)));
  assert.ok(bot.sent.every(row => row.replyId === null));
});
