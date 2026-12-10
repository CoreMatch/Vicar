import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import Fastify, { LogController } from 'fastify';

export const destinationPattern = /^[a-z][a-z0-9_-]{0,63}$/u;
export const keyPattern = /^[A-Za-z0-9._:-]{1,128}$/u;
export const commandType = 'org.corematch.botbridge.command.requested.v1';

export function fingerprint(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function authorized(authorization, secret) {
  if (typeof authorization !== 'string' || !authorization.startsWith('Bearer ')) return false;
  return timingSafeEqual(Buffer.from(fingerprint(authorization.slice(7))), Buffer.from(fingerprint(secret)));
}

export function plainText(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text || [...text].length > 500 || /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\ud800-\udfff]|<\s*(?:@|qqbot-at)/iu.test(text)) return null;
  return text;
}

export function success(reply, data, status = 200) {
  return reply.code(status).send({ success: true, message: status === 202 ? 'Accepted' : 'OK', data, meta: { request_id: reply.request.id } });
}

export function failure(reply, status, code, message) {
  return reply.code(status).send({ success: false, message, code, meta: { request_id: reply.request.id } });
}

export function serviceHTTP({ ready, tls, logger = false }) {
  const server = Fastify({ logger, logController: new LogController({ disableRequestLogging: true }), bodyLimit: 8192,
    requestIdHeader: false, genReqId: randomUUID, https: tls });
  server.get('/healthz', (_, reply) => success(reply, { status: 'ok' }));
  server.get('/readyz', (_, reply) => ready()
    ? success(reply, { status: 'ok' })
    : failure(reply, 503, 'botbridge_unavailable', 'Service is not ready'));
  server.setNotFoundHandler((_, reply) => failure(reply, 404, 'route_not_found', 'Route not found'));
  server.setErrorHandler((error, request, reply) => {
    if (error.statusCode === 413) return failure(reply, 413, 'invalid_request', 'Request body is too large');
    if (error.statusCode === 400 || error.statusCode === 415) return failure(reply, 400, 'invalid_request', 'Invalid request');
    request.log.error({ error_type: error.name, request_id: request.id }, 'Handler failed');
    return failure(reply, 503, 'botbridge_unavailable', 'Service unavailable');
  });
  return server;
}

export async function boundedBody(response, limit) {
  if (!response.body) return null;
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.length;
    if (length > limit) throw new Error('Response exceeds the configured limit');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function boundedJSON(response, limit = 8192) {
  const body = await boundedBody(response, limit);
  return body ? JSON.parse(body.toString('utf8')) : null;
}
