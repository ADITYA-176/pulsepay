import { setTimeout as sleep } from 'node:timers/promises';
import type { Pool } from 'pg';
import { log } from '../shared/log.ts';
import { webhookAttempts } from '../shared/metrics.ts';
import { sendWebhook } from './send-webhook.ts';
import type { SendResult, WebhookEvent } from './send-webhook.ts';

export type SenderOptions = {
  /** How long a merchant's server has to answer. */
  timeoutMs?: number;
  /** Waits between attempts. After the last one fails, the event is DEAD. */
  retryDelaysMs?: number[];
  pollIntervalMs?: number;
};

// A slow merchant can fill only its own places, never another merchant's.
const MAX_OPEN_PER_TENANT = 10;
// How long a claimed event is reserved. Must be longer than the timeout.
const RESERVATION_MS = 30_000;

/** Sends due webhook events until stopped. `stop` waits for requests that are already on their way. */
export function startWebhookSender(pool: Pool, options: SenderOptions = {}): { stop: () => Promise<void> } {
  const { timeoutMs = 5_000, retryDelaysMs = [1_000, 5_000, 25_000, 120_000], pollIntervalMs = 500 } = options;
  const open = new Map<string, number>(); // tenant ID → requests on their way
  const requests = new Set<Promise<void>>();
  let finished: { tenantId: string; result: SendResult }[] = [];
  let stopping = false;
  let wake = () => {};

  function start(event: WebhookEvent): void {
    open.set(event.tenant_id, (open.get(event.tenant_id) ?? 0) + 1);
    const request = sendWebhook(event, timeoutMs).then((result) => {
      finished.push({ tenantId: event.tenant_id, result });
      requests.delete(request);
      wake();
    });
    requests.add(request);
  }

  /** Saves everything that finished since last time in one statement, then frees those places. */
  async function saveFinished(): Promise<void> {
    if (finished.length === 0) return;
    const saving = [...finished]; // A copy: more requests can finish while these are saved.
    await saveResults(pool, saving.map(({ result }) => result), retryDelaysMs);
    finished = finished.slice(saving.length);
    for (const { result } of saving) webhookAttempts.inc({ result: result.error === null ? 'delivered' : 'failed' });
    for (const { tenantId } of saving) {
      const left = open.get(tenantId)! - 1;
      if (left === 0) open.delete(tenantId);
      else open.set(tenantId, left);
    }
  }

  async function run(): Promise<void> {
    while (!stopping) {
      const woken = new Promise<void>((resolve) => { wake = resolve; });
      try {
        await saveFinished();
        const events = await claimDueEvents(pool, open);
        events.forEach(start);
        if (events.length > 0) continue;
      } catch (error) {
        log('error', 'webhook sending failed, will retry', { error: String(error) });
        await sleep(pollIntervalMs);
        continue;
      }
      if (!stopping) await Promise.race([woken, sleep(pollIntervalMs)]);
    }
    await Promise.all(requests);
    await saveFinished();
  }

  const running = run();
  return {
    stop: async () => {
      stopping = true;
      wake();
      await running;
    },
  };
}

/**
 * Takes each tenant's due events, up to that tenant's free places, and reserves them by moving
 * next_attempt_at ahead. If this process crashes, they become due again when that time passes.
 */
async function claimDueEvents(pool: Pool, open: Map<string, number>): Promise<WebhookEvent[]> {
  const { rows } = await pool.query<WebhookEvent>(
    `WITH due AS (
       SELECT e.id
       FROM tenants t
       LEFT JOIN unnest($1::uuid[], $2::int[]) AS o (tenant_id, requests) ON o.tenant_id = t.id
       CROSS JOIN LATERAL (
         SELECT id FROM webhook_events
         WHERE tenant_id = t.id AND status = 'PENDING' AND next_attempt_at <= now()
         ORDER BY next_attempt_at
         LIMIT $3 - coalesce(o.requests, 0)
         FOR UPDATE SKIP LOCKED
       ) e
       WHERE t.webhook_url IS NOT NULL
     )
     UPDATE webhook_events e SET next_attempt_at = now() + $4 * interval '1 millisecond'
     FROM payouts p, tenants t
     -- An array, not a join: the planner cannot estimate the size of \`due\`, and after a large
     -- file it would scan both tables completely for every claim.
     WHERE e.id = ANY(ARRAY(SELECT id FROM due)) AND p.id = e.payout_id AND t.id = e.tenant_id
     RETURNING e.id, e.tenant_id, e.payout_id, p.external_ref, e.payout_status, e.version, e.created_at,
               t.webhook_url, t.webhook_secret`,
    [[...open.keys()], [...open.values()], MAX_OPEN_PER_TENANT, RESERVATION_MS],
  );
  return rows;
}

async function saveResults(pool: Pool, results: SendResult[], retryDelaysMs: number[]): Promise<void> {
  await pool.query(
    `UPDATE webhook_events e SET
       attempts = e.attempts + 1,
       status = CASE WHEN r.error IS NULL THEN 'DELIVERED'
                     WHEN e.attempts >= cardinality($4::int[]) THEN 'DEAD'
                     ELSE 'PENDING' END,
       next_attempt_at = now() + coalesce(($4::int[])[e.attempts + 1], 0) * interval '1 millisecond',
       last_error = r.error,
       latency_ms = r.latency_ms,
       delivered_at = CASE WHEN r.error IS NULL THEN now() END
     FROM unnest($1::uuid[], $2::text[], $3::int[]) AS r (id, error, latency_ms)
     WHERE e.id = r.id AND e.status = 'PENDING'`,
    [results.map((r) => r.id), results.map((r) => r.error), results.map((r) => r.latencyMs), retryDelaysMs],
  );
}
