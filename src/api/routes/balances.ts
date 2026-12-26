import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { errorResponse } from '../../shared/idempotency.ts';
import { idParamsSchema } from '../schemas.ts';

export function registerBalanceRoutes(app: FastifyInstance, pool: Pool): void {
  app.get<{ Params: { id: string } }>(
    '/tenants/:id/accounts',
    { schema: { params: idParamsSchema } },
    async (request, reply) => {
      // Every tenant is created with one wallet, so no wallet means no such tenant.
      const { rows } = await pool.query<{ id: string; balance_cents: string }>(
        'SELECT id, balance_cents FROM accounts WHERE tenant_id = $1',
        [request.params.id],
      );
      if (rows.length === 0) {
        const missing = errorResponse(404, 'TENANT_NOT_FOUND', 'The tenant does not exist');
        return reply.code(missing.status).send(missing.body);
      }
      return {
        accounts: rows.map((row) => ({ id: row.id, balance_cents: Number(row.balance_cents) })),
      };
    },
  );

  // One statement reads one consistent snapshot, so a transfer is never seen half done.
  app.get('/system/balance', async () => {
    const { rows } = await pool.query<{ total: string }>(
      'SELECT COALESCE(SUM(balance_cents), 0) AS total FROM accounts',
    );
    return { total_balance_cents: Number(rows[0]!.total) };
  });
}
