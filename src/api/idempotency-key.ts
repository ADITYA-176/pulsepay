import type { FastifyReply, FastifyRequest } from 'fastify';
import { errorResponse } from '../shared/idempotency.ts';

/** Returns the key, or sends a 400 and returns undefined. */
export function requireIdempotencyKey(request: FastifyRequest, reply: FastifyReply): string | undefined {
  const key = request.headers['idempotency-key'];
  if (typeof key === 'string' && key.length > 0 && key.length <= 255) return key;
  const missing = errorResponse(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key header of 1 to 255 characters');
  reply.code(missing.status).send(missing.body);
  return undefined;
}
