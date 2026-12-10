import { randomUUID } from 'node:crypto';
import { CloudEvent } from 'cloudevents';
import { openDatabase } from './database.js';
import { authorized, commandType, failure, serviceHTTP, success } from './http.js';
import { haCapabilities } from './probes.js';

const zone = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Singapore', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const formatState = { available: '正常', degraded: '异常', unavailable: '不可用', unknown: '状态未确认' };

export function createIntegration({ config, checks, logger = false, clock = Date.now, tickMs = 500 }) {
  const { db, close } = openDatabase(config.database, `CREATE TABLE IF NOT EXISTS samples (
    id TEXT PRIMARY KEY, stable INTEGER, sample INTEGER, streak INTEGER NOT NULL,
    observed INTEGER NOT NULL, detail TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS capability (
    id TEXT PRIMARY KEY, notified TEXT NOT NULL, pending_at INTEGER, last_sent INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS notices (
    id TEXT PRIMARY KEY, text TEXT NOT NULL, created INTEGER NOT NULL
  );`);
  const labels = config.role === 'mc' ? [['mc', 'Minecraft 入口']] : haCapabilities;
  const checkSet = new Map(checks.map(check => [check.id, check]));
  const running = new Map();
  const due = new Map();
  let worker;
  let nextSend = 0;
  let healthy = true;
  let stopping = false;
  const app = serviceHTTP({ logger, tls: config.tls, ready: () => healthy });

  const sample = db.prepare('SELECT * FROM samples WHERE id=?');
  const record = db.prepare('INSERT OR REPLACE INTO samples (id,stable,sample,streak,observed,detail) VALUES (?,?,?,?,?,?)');
  const saved = db.prepare('SELECT * FROM capability WHERE id=?');
  const save = db.prepare('INSERT OR REPLACE INTO capability VALUES (?,?,?,?)');

  function fresh(id, now) {
    const row = sample.get(id);
    if (!row || now - row.observed > checkSet.get(id).interval * 2) return null;
    return row;
  }

  function capability(id, now) {
    const liveness = fresh(`${id}.health`, now);
    if (liveness?.stable === 0) return 'unavailable';
    if (liveness?.stable !== 1) return 'unknown';
    if (!checkSet.has(`${id}.smoke`)) return 'available';
    const smoke = fresh(`${id}.smoke`, now);
    if (smoke?.stable === 0) return 'degraded';
    return smoke?.stable === 1 ? 'available' : 'unknown';
  }

  function updateSample(check, result, now) {
    const previous = sample.get(check.id);
    const observed = result.ok ? 1 : 0;
    const previousFresh = previous && now - previous.observed <= check.interval * 2;
    const contiguous = previousFresh && previous.sample === observed;
    const streak = contiguous ? previous.streak + 1 : 1;
    const stable = streak >= (observed ? 2 : 3) ? observed : previousFresh ? previous.stable : null;
    record.run(check.id, stable, observed, streak, now, JSON.stringify(result));
  }

  function message(now) {
    const time = zone.format(new Date(now));
    if (config.role === 'mc') {
      const state = capability('mc', now);
      const row = fresh('mc.health', now);
      const lastTime = row ? zone.format(new Date(row.observed)) : time;
      if (state === 'unavailable') return `Minecraft 入口暂不可连接，连续探测失败 · ${lastTime}`;
      if (state === 'unknown' || row.sample !== 1) return `Minecraft 入口状态未确认 · ${lastTime}`;
      const { online } = JSON.parse(row.detail);
      const count = online === undefined ? '' : ` · 当前在线 ${online} 人`;
      return `Minecraft 入口可连接${count} · ${lastTime}`;
    }
    const states = labels.map(([id, label]) => `${label}${formatState[capability(id, now)]}`);
    const latestObservation = db.prepare('SELECT max(observed) AS time FROM samples').get().time;
    const observed = latestObservation === null ? '等待首次探测' : `最近探测 ${zone.format(new Date(latestObservation))}`;
    return ['Armorial 签发未验证', ...states, observed].join(' · ');
  }

  const groupChanges = db.transaction(now => {
    const dueChanges = [];
    const grouping = config.role === 'ha' ? 60_000 : 0;
    for (const [id, label] of labels) {
      const state = capability(id, now);
      if (state === 'unknown') continue;
      const prior = saved.get(id);
      const incident = state === 'available' ? 'available' : 'affected';
      if (!prior) {
        save.run(id, incident, null, 0);
        continue;
      }
      if (incident === prior.notified) {
        if (prior.pending_at !== null) save.run(id, prior.notified, null, prior.last_sent);
        continue;
      }
      const pendingAt = prior.pending_at ?? now;
      if (prior.pending_at === null) save.run(id, prior.notified, pendingAt, prior.last_sent);
      if (incident === 'available' || now - prior.last_sent >= 300_000) {
        dueChanges.push({ id, label, incident, state, pendingAt });
      }
    }
    if (!dueChanges.some(change => now - change.pendingAt >= grouping)) return;
    const details = dueChanges.map(change => `${change.label}${change.incident === 'available' ? '已恢复' : formatState[change.state]}`);
    const text = `${config.role === 'ha' ? 'HA 状态变化：' : ''}${details.join('、')} · ${zone.format(new Date(now))}`;
    db.prepare('INSERT INTO notices VALUES (?,?,?)').run(randomUUID(), text, now);
    for (const change of dueChanges) save.run(change.id, change.incident, null, now);
  });

  function workerError(error) {
    healthy = false;
    app.log.error({ error_type: error.name }, 'Integration worker failed');
  }

  function trigger(check) {
    if (running.has(check.id)) return running.get(check.id);
    const work = Promise.resolve().then(check.probe).catch(() => ({ ok: false }))
      .then(result => updateSample(check, result, clock()))
      .catch(workerError).finally(() => running.delete(check.id));
    running.set(check.id, work);
    return work;
  }

  async function send(row) {
    try {
      const response = await fetch(`${config.bridgeURL}/v1/messages`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(4000),
        headers: { authorization: `Bearer ${config.producerToken}`, 'content-type': 'application/json', 'idempotency-key': row.id },
        body: JSON.stringify({ destination: config.destination, text: row.text }),
      });
      await response.body?.cancel();
      if (response.ok || (response.status < 500 && ![408, 429].includes(response.status))) {
        db.prepare('DELETE FROM notices WHERE id=?').run(row.id);
        if (!response.ok) app.log.warn({ notice_id: row.id, status: response.status }, 'Bridge rejected notice');
      }
    } catch (error) {
      if (error.code?.startsWith?.('SQLITE')) throw error;
      app.log.warn({ notice_id: row.id, error_type: error.name }, 'Could not reach bridge');
    }
  }

  function tick() {
    if (stopping || !healthy) return;
    const now = clock();
    for (const check of checks) if (now >= (due.get(check.id) ?? 0)) {
      due.set(check.id, now + check.interval);
      trigger(check);
    }
    groupChanges(now);
    db.prepare('DELETE FROM notices WHERE created<=?').run(now - 120_000);
    if (worker || now < nextSend) return;
    const row = db.prepare('SELECT * FROM notices ORDER BY created LIMIT 1').get();
    if (row) {
      nextSend = now + 5000;
      worker = send(row).catch(workerError).finally(() => { worker = undefined; });
    }
  }

  app.addContentTypeParser('application/cloudevents+json', { parseAs: 'string' }, app.getDefaultJsonParser('error', 'error'));
  app.post('/v1/commands', async (request, reply) => {
    if (!authorized(request.headers.authorization, config.commandToken)) return failure(reply, 401, 'invalid_credentials', 'Invalid bridge credential');
    let event;
    try {
      if (!request.headers['content-type']?.startsWith('application/cloudevents+json') || !request.body?.specversion) throw new Error();
      event = new CloudEvent(request.body);
      event.validate();
      const { command, destination, locale } = event.data ?? {};
      if (event.specversion !== '1.0' || event.type !== commandType || !event.time || event.datacontenttype !== 'application/json'
        || command !== `${config.role}.status` || locale !== 'zh-CN' || Object.keys(event.data).length !== 3 || typeof destination !== 'string') throw new Error();
    } catch {
      return failure(reply, 400, 'invalid_request', 'Invalid command event');
    }
    if (event.data.destination !== config.destination) return failure(reply, 403, 'insufficient_auth_level', 'Destination is not authorized');
    if (!healthy) return failure(reply, 503, 'botbridge_unavailable', 'Status store unavailable');
    if (config.role === 'mc' && (!sample.get('mc.health') || clock() - sample.get('mc.health').observed > 45_000)) {
      await trigger(checkSet.get('mc.health'));
    }
    return success(reply, { reply: { text: message(clock()) } });
  });

  const timer = setInterval(() => { try { tick(); } catch (error) { workerError(error); } }, tickMs);
  timer.unref();
  tick();
  app.addHook('onClose', async () => {
    stopping = true;
    clearInterval(timer);
    await Promise.allSettled([...running.values(), worker]);
    close();
  });
  return app;
}
