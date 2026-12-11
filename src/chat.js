import { randomBytes, randomUUID } from 'node:crypto';
import { armorialUser } from './accounts.js';
import { authorized, failure, fingerprint, keyPattern, plainText, success } from './http.js';
import { message } from './i18n.js';

const playerPattern = /^[A-Za-z0-9_]{1,16}$/u;
const ticketPattern = /^[A-Za-z0-9_-]{32}$/u;
const expiresIn = 15_000;

export function createChat({ app, db, groups, accounts, accountConfig, instance, clock, submit, statusData }) {
  const routes = new Map([...groups].filter(([, group]) => group.chat?.enabled));
  if (!routes.size) return null;
  db.exec(`
    CREATE TABLE IF NOT EXISTS chat_inbox (
      id TEXT PRIMARY KEY, destination TEXT NOT NULL, sender TEXT NOT NULL,
      target TEXT, text TEXT NOT NULL, expires INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS chat_inbox_expiry ON chat_inbox (destination,expires);
    CREATE TABLE IF NOT EXISTS chat_whisper_ticket (
      id TEXT PRIMARY KEY, instance TEXT NOT NULL, sender TEXT NOT NULL, uid INTEGER NOT NULL,
      destination TEXT NOT NULL, target TEXT NOT NULL, expires INTEGER NOT NULL,
      UNIQUE(instance,sender)
    );
  `);
  const state = new Map();
  const findTicket = db.prepare('SELECT * FROM chat_whisper_ticket WHERE id=? AND instance=? AND expires>?');
  const removeTicket = db.prepare('DELETE FROM chat_whisper_ticket WHERE id=?');
  const expireInbox = db.prepare('DELETE FROM chat_inbox WHERE expires<=?');
  const removeOtherTickets = db.prepare('DELETE FROM chat_whisper_ticket WHERE instance=? AND sender=?');
  const queueLength = db.prepare('SELECT count(*) AS total FROM chat_inbox WHERE destination=? AND expires>?');
  const insert = db.prepare('INSERT INTO chat_inbox VALUES (?,?,?,?,?,?)');
  const readInbox = db.prepare('SELECT id,sender,target,text FROM chat_inbox WHERE destination=? AND expires>? ORDER BY rowid LIMIT 16');
  const removeMessage = db.prepare('DELETE FROM chat_inbox WHERE id=?');
  const take = db.transaction((destination, now) => {
    const messages = readInbox.all(destination, now);
    for (const message of messages) removeMessage.run(message.id);
    return messages;
  });
  const pending = db.prepare("SELECT count(*) AS total FROM work WHERE kind='active' AND service=? AND status IN ('queued','sending') AND expires>?");
  const sent = db.prepare('SELECT count(*) AS total FROM active_attempt WHERE destination=? AND at>?');
  const previous = db.prepare("SELECT 1 FROM work WHERE kind='active' AND service=? AND request_key=?");
  const cleanTickets = db.prepare('DELETE FROM chat_whisper_ticket WHERE expires<=?');
  const storeTicket = db.prepare('INSERT INTO chat_whisper_ticket VALUES (?,?,?,?,?,?,?)');
  const maxText = value => {
    const text = plainText(value);
    return text && !text.includes('\n') && [...text].length <= 200 ? text : null;
  };

  function unavailable(destination, target) {
    const current = state.get(destination);
    if (!current || current.at + 5000 < clock()) return 'offline';
    if (target && !current.players.has(target.toLowerCase())) return 'player_offline';
    return null;
  }

  function enqueue(destination, sender, target, text) {
    const now = clock();
    const limit = queueLength.get(destination, now).total;
    const problem = unavailable(destination, target) ?? (limit >= 16 ? 'busy' : null);
    if (problem) return problem;
    insert.run(randomUUID(), destination, sender, target, text, now + expiresIn);
    return null;
  }

  function relayAuthorized(request) {
    const destination = request.params.destination;
    const route = routes.get(destination);
    return route && authorized(request.headers.authorization, route.chat.token) ? destination : null;
  }

  app.post('/v1/chat/:destination/deliveries', (request, reply) => {
    const destination = relayAuthorized(request);
    if (!destination) return failure(reply, 401, 'invalid_credentials', 'Invalid chat relay credential');
    const { players } = request.body ?? {};
    if (!Array.isArray(players) || players.length > 350 || Object.keys(request.body).length !== 1
      || players.some(player => typeof player !== 'string' || !playerPattern.test(player))) {
      return failure(reply, 400, 'invalid_request', 'Invalid online player list');
    }
    state.set(destination, { at: clock(), players: new Set(players.map(player => player.toLowerCase())) });
    return success(reply, { messages: take(destination, clock()) });
  });

  app.post('/v1/chat/:destination/messages', (request, reply) => {
    const destination = relayAuthorized(request);
    if (!destination) return failure(reply, 401, 'invalid_credentials', 'Invalid chat relay credential');
    const { player, text: raw } = request.body ?? {};
    const text = maxText(raw);
    const key = request.headers['idempotency-key'];
    if (!text || Object.keys(request.body).length !== 2 || typeof player !== 'string' || !playerPattern.test(player)
      || typeof key !== 'string' || !keyPattern.test(key)) {
      return failure(reply, 400, 'invalid_request', 'Invalid chat message');
    }
    const service = `chat:${destination}`;
    const now = clock();
    if (!previous.get(service, key) && (pending.get(service, now).total >= 2 || sent.get(destination, now - 60_000).total >= 2)) {
      return failure(reply.header('Retry-After', '60'), 429, 'botbridge_capacity_reached', 'Group message limit reached');
    }
    const result = submit(service, destination, key, `[Minecraft] ${player}：${text}`, expiresIn);
    if (result.conflict) return failure(reply, 409, 'botbridge_idempotency_conflict', 'Idempotency key already used');
    if (result.capacity) return failure(reply.header('Retry-After', '60'), 429, 'botbridge_capacity_reached', 'Group message limit reached');
    return success(reply, statusData(result.row), result.created ? 202 : 200);
  });

  const sendWhisper = db.transaction((id, uid, text) => {
    const ticket = findTicket.get(id, instance, clock());
    if (!ticket || !routes.has(ticket.destination) || !accounts) return 'expired';
    const bound = accounts.get(ticket.sender);
    if (ticket.uid !== uid || bound?.uid !== uid) return 'denied';
    const problem = enqueue(ticket.destination, bound.name, ticket.target, text);
    if (!problem) removeTicket.run(id);
    return problem;
  });

  app.post('/v1/chat/whispers', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const { ticket, text: raw } = request.body ?? {};
    const text = maxText(raw);
    if (!text || typeof ticket !== 'string' || !ticketPattern.test(ticket) || Object.keys(request.body).length !== 2) {
      return failure(reply, 400, 'invalid_request', 'Invalid whisper');
    }
    const id = fingerprint(ticket);
    if (!findTicket.get(id, instance, clock())) return failure(reply, 404, 'botbridge_whisper_expired', 'Whisper link expired');
    const user = await armorialUser(accountConfig.armorialURL, request.headers.authorization);
    if (!user) return failure(reply, 401, 'invalid_credentials', 'Sign in to Armorial');
    switch (sendWhisper(id, user.uid, text)) {
      case 'expired': return failure(reply, 404, 'botbridge_whisper_expired', 'Whisper link expired');
      case 'denied': return failure(reply, 403, 'insufficient_auth_level', 'Use the Armorial account bound to your QQ');
      case 'player_offline': return failure(reply, 409, 'botbridge_player_offline', 'Player is offline');
      case 'offline': return failure(reply, 503, 'botbridge_unavailable', 'Minecraft relay is offline');
      case 'busy': return failure(reply.header('Retry-After', '2'), 429, 'botbridge_capacity_reached', 'Minecraft relay queue is full');
      default: return success(reply, { status: 'queued' }, 202);
    }
  });

  return {
    shout(destination, bound, value) {
      const text = maxText(value);
      if (!text) return message('shoutUsage');
      const problem = enqueue(destination, bound.name, null, text);
      if (problem === 'offline') return message('chatOffline');
      if (problem === 'busy') return message('chatBusy');
      return message('shoutQueued');
    },
    whisper: db.transaction((destination, sender, bound, target) => {
      if (!playerPattern.test(target)) return message('whisperUsage');
      const problem = unavailable(destination, target);
      if (problem === 'offline') return message('chatOffline');
      if (problem === 'player_offline') return message('playerOffline');
      removeOtherTickets.run(instance, sender);
      const ticket = randomBytes(24).toString('base64url');
      storeTicket.run(fingerprint(ticket), instance, sender, bound.uid, destination, target, clock() + 5 * 60_000);
      return message('whisperLink', { link: `${accountConfig.panelURL}#whisper.${ticket}` });
    }),
    cancelWhisper: sender => removeOtherTickets.run(instance, sender),
    cleanup: now => { expireInbox.run(now); cleanTickets.run(now); },
  };
}
