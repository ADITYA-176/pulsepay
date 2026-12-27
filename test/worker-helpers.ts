import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { CSV_HEADER } from './csv-helpers.ts';
import { pool } from './helpers.ts';

export const SUNDAY = '2026-12-20T10:00:00Z';
export const MONDAY = '2026-12-21T10:00:00Z';
export const TUESDAY = '2026-12-22T10:00:00Z';

export type Row = { ref: string; to: string; cents?: number; at?: string };

export function csvOf(rows: Row[]): string {
  const lines = rows.map(({ ref, to, cents = 10_000, at = MONDAY }) => `${ref},${to},${cents},${at}`);
  return `${[CSV_HEADER, ...lines].join('\n')}\n`;
}

/** Other test files leave batches behind; the worker must not pick those up. */
export async function clearQueue(): Promise<void> {
  await pool.query("UPDATE payout_batches SET status = 'COMPLETED' WHERE status IN ('PENDING', 'PROCESSING')");
}

export async function escrowBalance(): Promise<number> {
  const { rows } = await pool.query("SELECT balance_cents FROM accounts WHERE name = 'platform_fee_escrow'");
  return Number(rows[0].balance_cents);
}

export async function totalBalance(): Promise<number> {
  const { rows } = await pool.query('SELECT sum(balance_cents) AS total FROM accounts');
  return Number(rows[0].total);
}

export async function topUp(accountId: string, cents: number): Promise<void> {
  await pool.query('UPDATE accounts SET balance_cents = balance_cents + $2 WHERE id = $1', [accountId, cents]);
}

export async function batchOf(batchId: string) {
  const { rows } = await pool.query(
    'SELECT status, total_rows, processed_rows, error_rows, started_at, finished_at FROM payout_batches WHERE id = $1',
    [batchId],
  );
  return rows[0];
}

export async function payoutsOf(tenantId: string) {
  const { rows } = await pool.query(
    `SELECT id, batch_id, external_ref AS ref, status, amount_cents::int AS cents, fee_cents::int AS fee,
            failure_reason, version
     FROM payouts WHERE tenant_id = $1 ORDER BY external_ref`,
    [tenantId],
  );
  return rows;
}

export async function errorsOf(batchId: string): Promise<{ row_number: number; external_ref: string | null; error: string }[]> {
  const { rows } = await pool.query(
    'SELECT row_number, external_ref, error FROM batch_row_errors WHERE batch_id = $1 ORDER BY row_number',
    [batchId],
  );
  return rows;
}

export async function eventsOf(tenantId: string, ref: string): Promise<string[]> {
  const { rows } = await pool.query(
    `SELECT e.version, e.payout_status FROM webhook_events e JOIN payouts p ON p.id = e.payout_id
     WHERE e.tenant_id = $1 AND p.external_ref = $2 ORDER BY e.version`,
    [tenantId, ref],
  );
  return rows.map((row) => `${row.version} ${row.payout_status}`);
}

/** Everything one batch changed, read in a single statement so the numbers belong together. */
export async function snapshot(batchId: string, merchantAccountId: string) {
  const { rows } = await pool.query(
    `SELECT b.status, b.processed_rows,
            (SELECT count(*)::int FROM payouts WHERE batch_id = b.id) AS payouts,
            (SELECT count(*)::int FROM payouts WHERE batch_id = b.id AND status = 'SETTLED') AS settled,
            (SELECT count(*)::int FROM webhook_events e JOIN payouts p ON p.id = e.payout_id
             WHERE p.batch_id = b.id) AS events,
            (SELECT balance_cents::bigint FROM accounts WHERE id = $2)::text AS merchant_cents
     FROM payout_batches b WHERE b.id = $1`,
    [batchId, merchantAccountId],
  );
  return { ...rows[0], merchant_cents: Number(rows[0].merchant_cents) };
}

/** Starts the real worker as its own process, as Docker would. */
export function startWorker(): ChildProcess {
  return spawn(process.execPath, ['src/worker/main.ts'], { env: { ...process.env, WORKER_METRICS_PORT: '0' }, stdio: 'ignore' });
}

export async function forceKill(worker: ChildProcess): Promise<void> {
  if (worker.exitCode !== null || worker.signalCode !== null) return;
  const exited = once(worker, 'exit');
  worker.kill('SIGKILL');
  await exited;
}
