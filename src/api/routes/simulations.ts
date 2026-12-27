import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { toCsvLine, PAYOUT_COLUMNS } from '../../shared/csv.ts';
import { analyticsQueries } from '../../shared/metrics.ts';
import { tenantNotFound } from '../errors.ts';
import { uuidSchema } from '../schemas.ts';

const PAYOUTS_PER_MERCHANT = 50; // Each payout sends two webhooks.
const MAX_WAIT_MS = 15_000;

const pairSchema = (first: string, second: string) => ({
  type: 'object',
  required: [first, second],
  properties: { [first]: uuidSchema, [second]: uuidSchema },
});

/** Runs on the server because a browser opens only a few connections at a time. */
export function registerSimulationRoutes(app: FastifyInstance, pool: Pool): void {
  /** Sends a request through the whole API, as a client would. */
  async function call(method: 'GET' | 'POST' | 'PUT', url: string, payload?: string | object, contentType = 'application/json') {
    const startedAt = performance.now();
    const response = await app.inject({
      method, url,
      ...(payload === undefined ? {} : { payload }),
      headers: { 'idempotency-key': randomUUID(), ...(payload === undefined ? {} : { 'content-type': contentType }) },
    });
    return { status: response.statusCode, body: response.json(), ms: performance.now() - startedAt };
  }

  async function walletOf(tenantId: string): Promise<string | undefined> {
    const { rows } = await pool.query<{ id: string }>('SELECT id FROM accounts WHERE tenant_id = $1', [tenantId]);
    return rows[0]?.id;
  }

  const totalBalance = async (): Promise<number> => (await call('GET', '/system/balance')).body.total_balance_cents;

  app.post<{ Body: { tenant_a: string; tenant_b: string } }>(
    '/simulations/transfers',
    { schema: { body: pairSchema('tenant_a', 'tenant_b') } },
    async (request, reply) => {
      const [a, b] = [await walletOf(request.body.tenant_a), await walletOf(request.body.tenant_b)];
      if (!a || !b) return reply.code(404).send(tenantNotFound().body);

      const totalBefore = await totalBalance();
      const results = await Promise.all(
        Array.from({ length: 50 }, (_, i) => {
          const [from, to] = i % 2 === 0 ? [a, b] : [b, a];
          return call('POST', '/transfers', { from_account_id: from, to_account_id: to, amount_cents: 100 });
        }),
      );
      return { ...summarize(results, 201), total_before_cents: totalBefore, total_after_cents: await totalBalance() };
    },
  );

  app.post<{ Body: { tenant_id: string } }>(
    '/simulations/analytics',
    { schema: { body: { type: 'object', required: ['tenant_id'], properties: { tenant_id: uuidSchema } } } },
    async (request, reply) => {
      if (!(await walletOf(request.body.tenant_id))) return reply.code(404).send(tenantNotFound().body);

      const queries = async () => (await analyticsQueries.get()).values[0]?.value ?? 0;
      const queriesBefore = await queries();
      const results = await Promise.all(
        Array.from({ length: 100 }, () => call('GET', `/tenants/${request.body.tenant_id}/analytics`)),
      );
      return { ...summarize(results, 200), database_queries: (await queries()) - queriesBefore };
    },
  );

  // Uploads a small real batch for each merchant, so the events go through the normal worker.
  app.post<{ Body: { slow_tenant: string; healthy_tenant: string } }>(
    '/simulations/webhooks',
    { schema: { body: pairSchema('slow_tenant', 'healthy_tenant') } },
    async (request, reply) => {
      const { slow_tenant: slow, healthy_tenant: healthy } = request.body;
      const [slowWallet, healthyWallet] = [await walletOf(slow), await walletOf(healthy)];
      if (!slowWallet || !healthyWallet) return reply.code(404).send(tenantNotFound().body);

      await call('PUT', `/mock-webhook/${slow}/mode`, { mode: 'delay' });
      await call('PUT', `/mock-webhook/${healthy}/mode`, { mode: '200' });
      const refs = Array.from({ length: PAYOUTS_PER_MERCHANT }, (_, i) => `BURST-${randomUUID()}-${i}`);
      const startedAt = performance.now();
      // The slow merchant goes first. They pay each other, so no extra accounts are needed.
      for (const [tenant, recipient] of [[slow, healthyWallet], [healthy, slowWallet]] as const) {
        const rows = refs.map((ref) => toCsvLine([ref, recipient, 100, new Date().toISOString()]));
        await call('POST', `/tenants/${tenant}/payout-batches`, toCsvLine(PAYOUT_COLUMNS) + rows.join(''), 'text/csv');
      }

      const expected = PAYOUTS_PER_MERCHANT * 2;
      let delivered = await deliveredEvents(healthy, refs);
      while (delivered < expected && performance.now() - startedAt < MAX_WAIT_MS) {
        await sleep(100);
        delivered = await deliveredEvents(healthy, refs);
      }
      return {
        events_per_merchant: expected,
        healthy_delivered: delivered,
        slow_delivered: await deliveredEvents(slow, refs),
        duration_ms: Math.round(performance.now() - startedAt),
      };
    },
  );

  async function deliveredEvents(tenantId: string, refs: string[]): Promise<number> {
    const { rows } = await pool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM payouts p JOIN webhook_events e ON e.payout_id = p.id
       WHERE p.tenant_id = $1 AND p.external_ref = ANY($2::text[]) AND e.status = 'DELIVERED'`,
      [tenantId, refs],
    );
    return rows[0]!.count;
  }
}

function summarize(results: { status: number; ms: number }[], expectedStatus: number) {
  const times = results.map((result) => result.ms).sort((a, b) => a - b);
  return {
    requests: results.length,
    succeeded: results.filter((result) => result.status === expectedStatus).length,
    median_ms: Math.round(times[times.length >> 1]!),
    slowest_ms: Math.round(times.at(-1)!),
  };
}
