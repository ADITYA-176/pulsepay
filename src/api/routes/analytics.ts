import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { config } from '../../shared/config.ts';
import { analyticsQueries } from '../../shared/metrics.ts';
import type { Cache } from '../cache.ts';
import { tenantNotFound } from '../errors.ts';
import { idParamsSchema } from '../schemas.ts';

type Analytics = {
  total_volume_cents: number;
  failure_rate: number;
  top_recipients: { recipient_account_id: string; total_cents: number }[];
};

export function registerAnalyticsRoutes(app: FastifyInstance, pool: Pool, cache: Cache): void {
  // Requests that arrive while an answer is being prepared wait for that same answer.
  const inProgress = new Map<string, Promise<Analytics | undefined>>();

  function analyticsFor(tenantId: string): Promise<Analytics | undefined> {
    let answer = inProgress.get(tenantId);
    if (!answer) {
      answer = readThroughCache(tenantId).finally(() => inProgress.delete(tenantId));
      inProgress.set(tenantId, answer);
    }
    return answer;
  }

  async function readThroughCache(tenantId: string): Promise<Analytics | undefined> {
    const key = `analytics:${tenantId}`;
    const cached = await cache.get<Analytics>(key);
    if (cached) return cached;

    const tenant = await pool.query('SELECT 1 FROM tenants WHERE id = $1', [tenantId]);
    if (tenant.rowCount === 0) return undefined;
    analyticsQueries.inc();
    const fresh = await calculate(pool, tenantId);
    await cache.set(key, fresh, config.analyticsCacheMs);
    return fresh;
  }

  app.get<{ Params: { id: string } }>(
    '/tenants/:id/analytics',
    { schema: { params: idParamsSchema } },
    async (request, reply) => {
      const analytics = await analyticsFor(request.params.id.toLowerCase());
      if (analytics) return analytics;
      const missing = tenantNotFound();
      return reply.code(missing.status).send(missing.body);
    },
  );
}

/** Reads the payouts once and adds them up per recipient; everything else follows from that. */
async function calculate(pool: Pool, tenantId: string): Promise<Analytics> {
  const { rows } = await pool.query<{ volume: string; settled: string; failed: string; top: Analytics['top_recipients'] }>(
    `WITH per_recipient AS (
       SELECT recipient_account_id,
              coalesce(sum(amount_cents) FILTER (WHERE status = 'SETTLED'), 0) AS total_cents,
              count(*) FILTER (WHERE status = 'SETTLED') AS settled,
              count(*) FILTER (WHERE status = 'FAILED') AS failed
       FROM payouts
       WHERE tenant_id = $1 AND created_at >= now() - interval '24 hours'
       GROUP BY recipient_account_id
     ), top AS (
       SELECT recipient_account_id, total_cents FROM per_recipient
       WHERE total_cents > 0 ORDER BY total_cents DESC, recipient_account_id LIMIT 10
     )
     SELECT coalesce(sum(total_cents), 0) AS volume,
            coalesce(sum(settled), 0) AS settled,
            coalesce(sum(failed), 0) AS failed,
            (SELECT coalesce(json_agg(top ORDER BY total_cents DESC, recipient_account_id), '[]') FROM top) AS top
     FROM per_recipient`,
    [tenantId],
  );
  const { volume, settled, failed, top } = rows[0]!;
  const finished = Number(settled) + Number(failed);
  return {
    total_volume_cents: Number(volume),
    failure_rate: finished === 0 ? 0 : Number(failed) / finished,
    top_recipients: top,
  };
}
