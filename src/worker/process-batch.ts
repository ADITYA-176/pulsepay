import { access } from 'node:fs/promises';
import { join } from 'node:path';
import type { Pool } from 'pg';
import { config } from '../shared/config.ts';
import { withTransaction } from '../shared/db.ts';
import { csvRows } from '../shared/metrics.ts';
import { findSupersededRows, readRows } from './payout-file.ts';
import { processChunk } from './process-chunk.ts';

const CHUNK_SIZE = 1_000;

type ClaimedBatch = { id: string; tenant_id: string; total_rows: number; processed_rows: number };

/**
 * Processes one batch from start to end. Returns false if there was nothing to do.
 * With `resumeInterrupted`, it picks batches that a crashed worker left as PROCESSING.
 * After `signal` is aborted, it stops at the next chunk and the batch can be resumed later.
 */
export async function processNextBatch(
  pool: Pool,
  options: { resumeInterrupted?: boolean; signal?: AbortSignal } = {},
): Promise<boolean> {
  const claimed = options.resumeInterrupted ? await findInterrupted(pool) : await claimPending(pool);
  if (!claimed) return false;

  const path = join(config.uploadDir, `${claimed.id}.csv`);
  if (!(await exists(path))) {
    await finish(pool, claimed.id, 'FAILED');
    return true;
  }

  const batch = { id: claimed.id, tenantId: claimed.tenant_id, ...(await findAccounts(pool, claimed.tenant_id)) };
  const superseded = await findSupersededRows(path, claimed.total_rows);
  let position = claimed.processed_rows;
  for await (const rows of readRows(path, position, CHUNK_SIZE)) {
    if (options.signal?.aborted) return true;
    const counts = await withTransaction(pool, (client) => processChunk(client, batch, position, rows, superseded));
    if (!counts) return true; // Another worker has this batch.
    for (const [result, count] of Object.entries(counts)) csvRows.inc({ result }, count);
    position += rows.length;
  }
  await finish(pool, claimed.id, 'COMPLETED');
  return true;
}

async function claimPending(pool: Pool): Promise<ClaimedBatch | undefined> {
  const { rows } = await pool.query<ClaimedBatch>(
    `UPDATE payout_batches SET status = 'PROCESSING', started_at = now()
     WHERE id = (
       SELECT id FROM payout_batches WHERE status = 'PENDING'
       ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED
     )
     RETURNING id, tenant_id, total_rows, processed_rows`,
  );
  return rows[0];
}

async function findInterrupted(pool: Pool): Promise<ClaimedBatch | undefined> {
  const { rows } = await pool.query<ClaimedBatch>(
    `SELECT id, tenant_id, total_rows, processed_rows FROM payout_batches
     WHERE status = 'PROCESSING' ORDER BY created_at LIMIT 1`,
  );
  return rows[0];
}

async function findAccounts(pool: Pool, tenantId: string) {
  const { rows } = await pool.query<{ merchant: string | null; escrow: string | null }>(
    `SELECT (SELECT id FROM accounts WHERE tenant_id = $1) AS merchant,
            (SELECT id FROM accounts WHERE name = 'platform_fee_escrow') AS escrow`,
    [tenantId],
  );
  const { merchant, escrow } = rows[0]!;
  if (!merchant || !escrow) throw new Error(`Tenant ${tenantId} has no wallet, or the escrow account is missing`);
  return { merchantAccountId: merchant, escrowAccountId: escrow };
}

async function finish(pool: Pool, batchId: string, status: 'COMPLETED' | 'FAILED'): Promise<void> {
  await pool.query(
    "UPDATE payout_batches SET status = $2, finished_at = now() WHERE id = $1 AND status = 'PROCESSING'",
    [batchId, status],
  );
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(() => true, () => false);
}
