import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { errorResponse } from '../../shared/idempotency.ts';
import { decodeCursor, encodeCursor } from '../cursor.ts';
import { tenantNotFound } from '../errors.ts';
import { idParamsSchema } from '../schemas.ts';

const DEFAULT_LIMIT = 50;
const querySchema = {
  type: 'object',
  properties: {
    limit: { type: 'string', pattern: '^([1-9][0-9]?|100)$' },
    cursor: { type: 'string', maxLength: 200 },
  },
};

type Query = { limit?: string; cursor?: string };

export function registerPayoutRoutes(app: FastifyInstance, pool: Pool): void {
  app.get<{ Params: { id: string }; Querystring: Query }>(
    '/tenants/:id/payouts',
    { schema: { params: idParamsSchema, querystring: querySchema } },
    async (request, reply) => {
      const limit = Number(request.query.limit ?? DEFAULT_LIMIT);
      const cursor = request.query.cursor === undefined ? undefined : decodeCursor(request.query.cursor);
      if (request.query.cursor !== undefined && !cursor) {
        const invalid = errorResponse(400, 'INVALID_REQUEST', 'The cursor is not valid. Use next_cursor from the previous page');
        return reply.code(invalid.status).send(invalid.body);
      }

      // One extra row tells us whether there is another page.
      const { rows } = await pool.query(
        `SELECT id, batch_id, external_ref, recipient_account_id, amount_cents, fee_cents,
                status, failure_reason, created_at, updated_at,
                to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_time
         FROM payouts
         WHERE tenant_id = $1 ${cursor ? 'AND (created_at, id) < ($3::timestamptz, $4::uuid)' : ''}
         ORDER BY created_at DESC, id DESC
         LIMIT $2`,
        [request.params.id, limit + 1, ...(cursor ? [cursor.createdAt, cursor.id] : [])],
      );
      if (rows.length === 0) {
        const tenant = await pool.query('SELECT 1 FROM tenants WHERE id = $1', [request.params.id]);
        if (tenant.rowCount === 0) {
          const missing = tenantNotFound();
          return reply.code(missing.status).send(missing.body);
        }
      }

      const page = rows.slice(0, limit);
      const last = page.at(-1);
      return {
        payouts: page.map(({ cursor_time, ...payout }) => ({
          ...payout,
          amount_cents: Number(payout.amount_cents),
          fee_cents: Number(payout.fee_cents),
        })),
        next_cursor: rows.length > limit ? encodeCursor({ createdAt: last.cursor_time, id: last.id }) : null,
      };
    },
  );
}
