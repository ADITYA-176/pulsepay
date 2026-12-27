import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { errorResponse, hashRequest, withIdempotency } from '../../shared/idempotency.ts';
import { tenantNotFound } from '../errors.ts';
import { requireIdempotencyKey } from '../idempotency-key.ts';
import { idParamsSchema } from '../schemas.ts';

const STATUSES = ['PENDING', 'DELIVERED', 'DEAD'];
const EVENTS_SHOWN = 50;

const urlBodySchema = {
  type: 'object',
  required: ['url'],
  additionalProperties: false,
  properties: { url: { type: 'string', maxLength: 2_000 } },
};
const eventsQuerySchema = { type: 'object', properties: { status: { type: 'string', enum: STATUSES } } };

type IdParams = { Params: { id: string } };

export function registerWebhookRoutes(app: FastifyInstance, pool: Pool): void {
  app.put<IdParams & { Body: { url: string } }>(
    '/tenants/:id/webhook',
    { schema: { params: idParamsSchema, body: urlBodySchema } },
    async (request, reply) => {
      if (!isWebUrl(request.body.url)) {
        const invalid = errorResponse(400, 'INVALID_REQUEST', 'url must be a full http or https address without a username or password');
        return reply.code(invalid.status).send(invalid.body);
      }
      // The first secret is kept, so repeating this request changes nothing.
      const { rows } = await pool.query(
        `UPDATE tenants SET webhook_url = $2, webhook_secret = coalesce(webhook_secret, $3)
         WHERE id = $1 RETURNING webhook_url AS url, webhook_secret AS secret`,
        [request.params.id, request.body.url, randomBytes(32).toString('hex')],
      );
      if (rows[0]) return rows[0];
      const missing = tenantNotFound();
      return reply.code(missing.status).send(missing.body);
    },
  );

  app.get<IdParams & { Querystring: { status?: string } }>(
    '/tenants/:id/webhook-events',
    { schema: { params: idParamsSchema, querystring: eventsQuerySchema } },
    async (request, reply) => {
      const { status } = request.query;
      // Reads the newest few of each status, which the index has ready, instead of all events.
      const { rows } = await pool.query(
        `SELECT e.id, e.payout_id, p.external_ref, e.payout_status, e.version, e.status, e.attempts,
                e.next_attempt_at, e.last_error, e.latency_ms, e.created_at, e.delivered_at
         FROM unnest($2::text[]) AS s (status)
         CROSS JOIN LATERAL (
           SELECT * FROM webhook_events
           WHERE tenant_id = $1 AND status = s.status
           ORDER BY created_at DESC LIMIT $3
         ) e
         JOIN payouts p ON p.id = e.payout_id
         ORDER BY e.created_at DESC, e.version DESC LIMIT $3`,
        [request.params.id, status ? [status] : STATUSES, EVENTS_SHOWN],
      );
      if (rows.length === 0) {
        const tenant = await pool.query('SELECT 1 FROM tenants WHERE id = $1', [request.params.id]);
        if (tenant.rowCount === 0) {
          const missing = tenantNotFound();
          return reply.code(missing.status).send(missing.body);
        }
      }
      return { events: rows };
    },
  );

  app.post<IdParams>('/webhook-events/:id/replay', { schema: { params: idParamsSchema } }, async (request, reply) => {
    const key = requireIdempotencyKey(request, reply);
    if (key === undefined) return reply;

    const id = request.params.id.toLowerCase();
    const hash = hashRequest(['POST /webhook-events/:id/replay', id]);
    const response = await withIdempotency(pool, { key, hash }, async (client) => {
      const replayed = await client.query(
        `UPDATE webhook_events SET status = 'PENDING', attempts = 0, next_attempt_at = now()
         WHERE id = $1 AND status = 'DEAD'`,
        [id],
      );
      if (replayed.rowCount === 1) return { status: 202, body: { id, status: 'PENDING' } };
      const event = await client.query('SELECT 1 FROM webhook_events WHERE id = $1', [id]);
      return event.rowCount === 0
        ? errorResponse(404, 'EVENT_NOT_FOUND', 'The webhook event does not exist')
        : errorResponse(409, 'EVENT_NOT_DEAD', 'Only an event that has used up its attempts can be replayed');
    });
    return reply.code(response.status).send(response.body);
  });
}

function isWebUrl(text: string): boolean {
  if (!URL.canParse(text)) return false;
  const { protocol, username, password } = new URL(text);
  return (protocol === 'http:' || protocol === 'https:') && username === '' && password === '';
}
