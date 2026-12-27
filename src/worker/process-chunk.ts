import type { PoolClient } from 'pg';
import { isInvalid } from './payout-file.ts';
import type { InvalidRow, ParsedRow, ValidRow } from './payout-file.ts';

export type Batch = { id: string; tenantId: string; merchantAccountId: string; escrowAccountId: string };
export type ChunkCounts = { settled: number; failed: number; rejected: number };
type Payout = { id: string; version: number; row: ValidRow; feeCents: bigint };

/**
 * Does everything for one chunk of rows. Must run inside one transaction, so that the payouts,
 * the money, the webhook events and the position in the file are saved together or not at all.
 * Returns undefined, having changed nothing, if another worker has already done this chunk.
 */
export async function processChunk(
  client: PoolClient,
  batch: Batch,
  position: number,
  rows: ParsedRow[],
  superseded: Set<number>,
): Promise<ChunkCounts | undefined> {
  // Goes first because it also locks the batch: a second worker waits here, then finds the
  // position has moved and stops.
  const moved = await client.query(
    `UPDATE payout_batches SET processed_rows = $3
     WHERE id = $1 AND processed_rows = $2 AND status = 'PROCESSING'`,
    [batch.id, position, position + rows.length],
  );
  if (moved.rowCount === 0) return undefined;

  const errors: InvalidRow[] = [];
  const reject = (row: ValidRow, error: string) =>
    errors.push({ rowNumber: row.rowNumber, externalRef: row.externalRef, error });

  const valid: ValidRow[] = [];
  for (const row of rows) {
    if (isInvalid(row)) errors.push(row);
    else if (superseded.has(row.rowNumber)) reject(row, 'This file has a newer or earlier row with the same external_ref, which is used instead');
    else valid.push(row);
  }

  const payable = await keepKnownRecipients(client, valid, reject);
  const payouts = await createPayouts(client, batch, payable, reject);
  const settled = await settle(client, batch, payouts);
  await saveErrors(client, batch.id, errors);
  return { settled, failed: payouts.length - settled, rejected: errors.length };
}

type Reject = (row: ValidRow, error: string) => void;

async function keepKnownRecipients(client: PoolClient, rows: ValidRow[], reject: Reject): Promise<ValidRow[]> {
  const ids = [...new Set(rows.map((row) => row.recipientId))];
  const { rows: found } = await client.query<{ id: string }>('SELECT id FROM accounts WHERE id = ANY($1::uuid[])', [ids]);
  const known = new Set(found.map((account) => account.id));
  return rows.filter((row) => {
    if (known.has(row.recipientId)) return true;
    reject(row, 'The recipient account does not exist');
    return false;
  });
}

/** Creates new payouts and reopens failed ones that have a newer row. Rejects all other repeats. */
async function createPayouts(client: PoolClient, batch: Batch, rows: ValidRow[], reject: Reject): Promise<Payout[]> {
  if (rows.length === 0) return [];
  const fees = rows.map((row) => (row.amountCents + 50n) / 100n); // 1%, rounded half-up

  // Sorted, so two workers that touch the same references lock them in the same order.
  const { rows: saved } = await client.query<{ id: string; external_ref: string; version: number }>(
    `INSERT INTO payouts AS p
       (tenant_id, batch_id, external_ref, recipient_account_id, amount_cents, fee_cents, updated_at, status)
     SELECT $1, $2, r.*, 'CREATED'
     FROM unnest($3::text[], $4::uuid[], $5::bigint[], $6::bigint[], $7::timestamptz[])
       AS r (external_ref, recipient_account_id, amount_cents, fee_cents, updated_at)
     ORDER BY r.external_ref
     ON CONFLICT (tenant_id, external_ref) DO UPDATE SET
       batch_id = excluded.batch_id, recipient_account_id = excluded.recipient_account_id,
       amount_cents = excluded.amount_cents, fee_cents = excluded.fee_cents, updated_at = excluded.updated_at,
       status = 'CREATED', failure_reason = NULL, version = p.version + 1
     WHERE p.status = 'FAILED' AND p.updated_at < excluded.updated_at
     RETURNING p.id, p.external_ref, p.version`,
    [
      batch.tenantId, batch.id,
      rows.map((row) => row.externalRef),
      rows.map((row) => row.recipientId),
      rows.map((row) => row.amountCents),
      fees,
      rows.map((row) => new Date(row.updatedAt).toISOString()),
    ],
  );

  const savedByRef = new Map(saved.map((payout) => [payout.external_ref, payout]));
  const refused = rows.filter((row) => !savedByRef.has(row.externalRef));
  await explainRefusals(client, batch.tenantId, refused, reject);

  // Back in file order, which decides who is paid first.
  return rows.flatMap((row, i) => {
    const payout = savedByRef.get(row.externalRef);
    return payout ? [{ id: payout.id, version: payout.version, row, feeCents: fees[i]! }] : [];
  });
}

async function explainRefusals(client: PoolClient, tenantId: string, rows: ValidRow[], reject: Reject): Promise<void> {
  if (rows.length === 0) return;
  const { rows: existing } = await client.query<{ external_ref: string; status: string; updated_at: Date }>(
    'SELECT external_ref, status, updated_at FROM payouts WHERE tenant_id = $1 AND external_ref = ANY($2::text[])',
    [tenantId, rows.map((row) => row.externalRef)],
  );
  const byRef = new Map(existing.map((payout) => [payout.external_ref, payout]));
  for (const row of rows) {
    const payout = byRef.get(row.externalRef)!;
    reject(
      row,
      payout.updated_at.getTime() < row.updatedAt
        ? 'This external_ref is already settled and cannot be changed'
        : 'This external_ref was already processed with the same or a newer updated_at',
    );
  }
}

/** Pays in file order. A payout the merchant cannot afford fails; later ones may still fit. Returns how many settled. */
async function settle(client: PoolClient, batch: Batch, payouts: Payout[]): Promise<number> {
  if (payouts.length === 0) return 0;

  // Same lock and same order as POST /transfers, so the two cannot deadlock.
  const ids = new Set([batch.merchantAccountId, batch.escrowAccountId, ...payouts.map((p) => p.row.recipientId)]);
  const { rows: accounts } = await client.query<{ id: string; balance_cents: string }>(
    'SELECT id, balance_cents FROM accounts WHERE id = ANY($1::uuid[]) ORDER BY id FOR NO KEY UPDATE',
    [[...ids]],
  );
  const merchant = accounts.find((account) => account.id === batch.merchantAccountId)!;
  const merchantCents = BigInt(merchant.balance_cents);

  const changes = new Map<string, bigint>();
  const changeOf = (accountId: string) => changes.get(accountId) ?? 0n;
  const add = (accountId: string, cents: bigint) => changes.set(accountId, changeOf(accountId) + cents);

  const settled = payouts.map(({ row, feeCents }) => {
    const cost = row.amountCents + feeCents;
    if (merchantCents + changeOf(batch.merchantAccountId) < cost) return false;
    add(batch.merchantAccountId, -cost);
    add(row.recipientId, row.amountCents);
    add(batch.escrowAccountId, feeCents);
    return true;
  });

  await client.query(
    `UPDATE accounts a SET balance_cents = a.balance_cents + c.cents
     FROM unnest($1::uuid[], $2::bigint[]) AS c (id, cents) WHERE a.id = c.id`,
    [[...changes.keys()], [...changes.values()]],
  );
  const payoutIds = payouts.map((payout) => payout.id);
  await client.query(
    `UPDATE payouts p SET
       status = CASE WHEN s.settled THEN 'SETTLED' ELSE 'FAILED' END,
       failure_reason = CASE WHEN s.settled THEN NULL ELSE 'Insufficient funds' END,
       version = p.version + 1
     FROM unnest($1::uuid[], $2::boolean[]) AS s (id, settled) WHERE p.id = s.id`,
    [payoutIds, settled],
  );
  await client.query(
    `INSERT INTO webhook_events (tenant_id, payout_id, payout_status, version)
     SELECT $1, e.* FROM unnest($2::uuid[], $3::text[], $4::int[]) AS e (payout_id, payout_status, version)`,
    [
      batch.tenantId,
      payoutIds.flatMap((id) => [id, id]),
      settled.flatMap((ok) => ['CREATED', ok ? 'SETTLED' : 'FAILED']),
      payouts.flatMap(({ version }) => [version, version + 1]),
    ],
  );
  return settled.filter(Boolean).length;
}

async function saveErrors(client: PoolClient, batchId: string, errors: InvalidRow[]): Promise<void> {
  if (errors.length === 0) return;
  await client.query(
    `INSERT INTO batch_row_errors (batch_id, row_number, external_ref, error)
     SELECT $1, e.* FROM unnest($2::int[], $3::text[], $4::text[]) AS e (row_number, external_ref, error)`,
    [batchId, errors.map((e) => e.rowNumber), errors.map((e) => e.externalRef), errors.map((e) => e.error)],
  );
  await client.query('UPDATE payout_batches SET error_rows = error_rows + $2 WHERE id = $1', [batchId, errors.length]);
}
