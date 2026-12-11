import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { CloudEvent } from 'cloudevents';
import { v5 as uuidv5 } from 'uuid';
import { openDatabase } from './database.js';
import { createCommunity } from './community.js';
import { commandText, statusCommands } from './commands.js';
import { authorized, boundedJSON, commandType, destinationPattern, failure, fingerprint, keyPattern, plainText, serviceHTTP, success } from './http.js';
import { defaultLocale, translate } from './i18n.js';

const commands = new Map(statusCommands.map(({ command, id }) => [command, id]));
const day = 86_400_000;

function statusData(row) {
  return {
    message_id: row.id,
    status: row.status,
    created_at: new Date(row.created).toISOString(),
    updated_at: new Date(row.updated).toISOString(),
    ...(row.failure ? { failure_code: row.failure } : {}),
  };
}

const schema = `
    CREATE TABLE IF NOT EXISTS work (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, service TEXT NOT NULL,
      destination TEXT NOT NULL, request_key TEXT NOT NULL, signature TEXT,
      command TEXT, provider_message_id TEXT, text TEXT, status TEXT NOT NULL, locale TEXT,
      failure TEXT, created INTEGER NOT NULL, updated INTEGER NOT NULL,
      due INTEGER NOT NULL, expires INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
      UNIQUE(kind, service, request_key)
    );
    CREATE INDEX IF NOT EXISTS work_due ON work (kind, status, due);
    CREATE TABLE IF NOT EXISTS active_attempt (destination TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS active_attempt_at ON active_attempt (destination, at);
`;

export function createBridge({ config, adapter, logger = false, clock = Date.now, tickMs = 200 }) {
  const { db, close } = openDatabase(config.database, schema);
  if (!db.pragma('table_info(work)').some(column => column.name === 'locale')) db.exec('ALTER TABLE work ADD COLUMN locale TEXT');
  db.prepare(`UPDATE work SET status='unknown', failure='delivery_unknown', updated=?, text=NULL, provider_message_id=NULL WHERE status='sending'`).run(clock());
  db.exec("UPDATE work SET status='queued' WHERE status='handling'");
  const groups = new Map(Object.entries(config.groups));
  const services = new Map(Object.entries(config.services));
  const byExternalGroup = new Map([...groups].map(([alias, group]) => [group.externalId, alias]));
  const processing = new Map();
  const resolvingLocale = new Map();
  let active;
  let stopping = false;
  let workerHealthy = true;
  let nextCleanup = 0;
  const app = serviceHTTP({ logger, tls: config.tls, ready: () => workerHealthy && adapter.ready() });

  const get = db.prepare('SELECT * FROM work WHERE id=?');
  const findSubmission = db.prepare("SELECT * FROM work WHERE kind='active' AND service=? AND request_key=?");
  const insert = db.prepare(`INSERT OR IGNORE INTO work
    (id,kind,service,destination,request_key,signature,command,provider_message_id,text,status,locale,created,updated,due,expires)
    VALUES (@id,@kind,@service,@destination,@key,@signature,@command,@providerId,@text,'queued',@locale,@now,@now,@now,@expires)`);
  const finish = db.prepare('UPDATE work SET status=?,failure=?,updated=?,text=NULL,provider_message_id=NULL WHERE id=?');
  const setCommandLocale = db.prepare('UPDATE work SET locale=? WHERE id=?');
  const startSend = db.prepare("UPDATE work SET status='sending',attempts=attempts+1,updated=? WHERE id=?");
  const pendingPerService = db.prepare("SELECT count(*) AS total FROM work WHERE service=? AND kind='active' AND status IN ('queued','sending')");
  const pendingCommands = db.prepare("SELECT count(*) AS total FROM work WHERE service=? AND kind='command' AND status IN ('queued','handling','sending')");
  const submit = db.transaction((service, destination, key, text, lifetime = 120_000) => {
    const now = clock();
    const signature = fingerprint(JSON.stringify([destination, text]));
    const previous = findSubmission.get(service, key);
    if (previous) return previous.signature === signature ? { row: previous } : { conflict: true };
    if (pendingPerService.get(service).total >= 64) return { capacity: true };
    const id = randomUUID();
    insert.run({ id, kind: 'active', service, destination, key, signature, command: null, providerId: null, text, locale: null, now, expires: now + lifetime });
    return { row: get.get(id), created: true };
  });

  const community = createCommunity({ app, db, config, groups, adapter, clock, submit, statusData, panelStatuses });

  function producer(request) {
    for (const [name, service] of services) if (authorized(request.headers.authorization, service.producerToken)) return [name, service];
    return [];
  }

  app.post('/v1/messages', (request, reply) => {
    const [name, service] = producer(request);
    if (!service) return failure(reply, 401, 'invalid_credentials', 'Invalid producer credential');
    const { destination, text: supplied } = request.body ?? {};
    const text = plainText(supplied);
    const key = request.headers['idempotency-key'];
    if (Object.keys(request.body ?? {}).length !== 2 || !text || typeof destination !== 'string' || !destinationPattern.test(destination)
      || typeof key !== 'string' || !keyPattern.test(key)) return failure(reply, 400, 'invalid_request', 'Invalid message or idempotency key');
    if (!service.destinations.includes(destination)) return failure(reply, 403, 'insufficient_auth_level', 'Destination is not authorized');
    const result = submit(name, destination, key, text);
    if (result.conflict) return failure(reply, 409, 'botbridge_idempotency_conflict', 'Idempotency key already used');
    if (result.capacity) return failure(reply.header('Retry-After', '2'), 429, 'botbridge_capacity_reached', 'Producer queue is full');
    return success(reply, statusData(result.row), result.created ? 202 : 200);
  });

  app.get('/v1/messages/:message_id', (request, reply) => {
    const [name] = producer(request);
    if (!name) return failure(reply, 401, 'invalid_credentials', 'Invalid producer credential');
    const row = get.get(request.params.message_id);
    if (row?.kind !== 'active' || row.service !== name) return failure(reply, 404, 'botbridge_message_not_found', 'Message not found');
    return success(reply, statusData(row));
  });

  function admit(event) {
    if (stopping || !workerHealthy || event.bot || !event.plain || typeof event.id !== 'string' || !event.id || typeof event.content !== 'string') return;
    const destination = byExternalGroup.get(event.group);
    if (!destination || /[\r\n]/u.test(event.content)) return;
    const text = commandText(event.content, event.mentioned);
    if (text === null || community.admit(event, destination, text)) return;
    const command = commands.get(text.replace(/[ \t]+/gu, ' '));
    const service = command && groups.get(destination).routes[command];
    if (!service || pendingCommands.get(service).total >= 32) return;
    const now = clock();
    const key = fingerprint(JSON.stringify([adapter.name, adapter.instance, event.group, event.id]));
    const id = uuidv5(key, uuidv5.URL);
    const fallback = groups.get(destination).locale ?? defaultLocale;
    if (!insert.run({ id, kind: 'command', service, destination, key, signature: null, command,
      providerId: event.id, text: null, locale: fallback, now, expires: now + 30_000 }).changes) return;
    const task = community.localeFor(event.sender, fallback)
      .then(locale => { if (locale !== fallback) setCommandLocale.run(locale, id); })
      .catch(workerError).finally(() => resolvingLocale.delete(id));
    resolvingLocale.set(id, task);
  }

  async function commandReply(row) {
    const service = services.get(row.service);
    if (!service) return null;
    const locale = row.locale ?? defaultLocale;
    const event = new CloudEvent({ id: row.id, source: config.source, type: commandType, time: new Date(row.created).toISOString(),
      datacontenttype: 'application/json', data: { command: row.command, destination: row.destination, locale } });
    for (let attempt = 0; attempt < 2 && clock() - row.created < 6000; attempt++) {
      let response;
      try {
        response = await fetch(service.commandURL, {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(Math.min(2500, 6000 - (clock() - row.created))),
          headers: { 'content-type': 'application/cloudevents+json', authorization: `Bearer ${service.commandToken}` },
          body: JSON.stringify(event),
        });
        if (response.ok) {
          const value = await boundedJSON(response);
          return value?.success === true ? plainText(value.data?.reply?.text) : null;
        }
        await response.body?.cancel();
      } catch (error) {
        if (response?.ok) return null;
      }
      if (response && ![408, 429].includes(response.status) && response.status < 500) break;
      if (attempt === 0) await delay(100);
    }
    return null;
  }

  function panelStatuses(event, destination, locale) {
    const { routes } = groups.get(destination);
    const created = clock();
    return Promise.all(statusCommands.filter(({ id }) => Object.hasOwn(routes, id)).map(async ({ id: command, label }) => {
      const key = fingerprint(JSON.stringify([adapter.name, adapter.instance, event.group, event.id, command]));
      const text = await commandReply({ id: uuidv5(key, uuidv5.URL), service: routes[command], command, destination, locale, created });
      return text ?? `${translate(locale, label)} · ${translate(locale, 'statusUnavailable')}`;
    }));
  }

  async function deliver(row, text) {
    const now = clock();
    if (now >= row.expires) return finish.run('failed', 'delivery_expired', now, row.id);
    const proactive = row.kind === 'active';
    if (proactive && row.service.startsWith('chat:') && !groups.get(row.destination)?.chat?.enabled) {
      return finish.run('failed', 'delivery_denied', now, row.id);
    }
    startSend.run(now, row.id);
    if (proactive) db.prepare('INSERT INTO active_attempt VALUES (?,?)').run(row.destination, now);
    let result;
    try {
      result = await adapter.send(groups.get(row.destination).externalId, text, row.provider_message_id);
    } catch {
      result = { status: 'unknown', code: 'delivery_unknown' };
    }
    if (result.status === 'retry' && proactive && row.attempts + 1 < 3) {
      const retryAt = clock() + Math.max(result.retryAfterMs ?? 0, 1000 * 2 ** row.attempts + Math.floor(Math.random() * 250));
      if (retryAt < row.expires) {
        db.prepare("UPDATE work SET status='queued',due=?,updated=? WHERE id=?").run(retryAt, clock(), row.id);
        return;
      }
    }
    const status = result.status === 'retry' ? 'failed' : result.status;
    finish.run(status, result.code ?? null, clock(), row.id);
    const log = status === 'delivered' ? app.log.info.bind(app.log) : app.log.warn.bind(app.log);
    log({ message_id: row.id, destination: row.destination, status, code: result.code }, 'Delivery completed');
  }

  async function processCommand(row) {
    db.prepare("UPDATE work SET status='handling',updated=? WHERE id=?").run(clock(), row.id);
    const text = row.text ?? await commandReply(row) ?? translate(row.locale ?? defaultLocale, 'statusUnavailable');
    db.prepare("UPDATE work SET text=?, status='queued', updated=? WHERE id=?").run(text, clock(), row.id);
    if (adapter.ready()) await deliver(row, text);
  }

  function workerError(error) {
    workerHealthy = false;
    app.log.error({ error_type: error.name }, 'Durable worker failed');
  }

  function tick() {
    if (stopping || !workerHealthy) return;
    const now = clock();
    db.prepare(`UPDATE work SET status='failed',failure='delivery_expired',updated=?,text=NULL,provider_message_id=NULL
      WHERE status='queued' AND expires<=?`).run(now, now);
    if (now >= nextCleanup) {
      db.prepare("DELETE FROM work WHERE updated<? AND status IN ('delivered','failed','unknown')").run(now - 7 * day);
      db.prepare('DELETE FROM active_attempt WHERE at<=?').run(now - 60_000);
      community.cleanup(now);
      nextCleanup = now + 60_000;
    }
    if (!adapter.ready()) return;
    for (const name of services.keys()) {
      if (processing.has(name)) continue;
      const row = db.prepare("SELECT * FROM work WHERE kind='command' AND status='queued' AND service=? ORDER BY created LIMIT 1").get(name);
      if (row && !resolvingLocale.has(row.id)) processing.set(name, processCommand(row).catch(workerError).finally(() => processing.delete(name)));
    }
    if (active) return;
    const row = db.prepare(`SELECT * FROM work AS w WHERE kind='active' AND status='queued' AND due<=?
      AND (SELECT count(*) FROM active_attempt AS a WHERE a.destination=w.destination AND a.at>?)<2
      ORDER BY (w.service GLOB 'chat:*'), created LIMIT 1`).get(now, now - 60_000);
    if (row) active = deliver(row, row.text).catch(workerError).finally(() => { active = undefined; });
  }

  const timer = setInterval(() => { try { tick(); } catch (error) { workerError(error); } }, tickMs);
  timer.unref();
  adapter.onMessage(admit);
  app.addHook('onClose', async () => {
    stopping = true;
    clearInterval(timer);
    await Promise.allSettled([...processing.values(), ...resolvingLocale.values(), active, community.close()]);
    try { await adapter.stop(); } finally { close(); }
  });
  return app;
}
