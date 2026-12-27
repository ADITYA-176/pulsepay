import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { createPool } from '../src/shared/db.ts';

export const pool = createPool();

export async function createAccount(input: { balanceCents: number }): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    'INSERT INTO accounts (balance_cents) VALUES ($1) RETURNING id',
    [input.balanceCents],
  );
  return rows[0]!.id;
}

export async function balanceOf(accountId: string): Promise<number> {
  const { rows } = await pool.query<{ balance_cents: string }>(
    'SELECT balance_cents FROM accounts WHERE id = $1',
    [accountId],
  );
  return Number(rows[0]!.balance_cents);
}

/** An ID in the right format that belongs to no account. */
export function unknownAccountId(): string {
  return randomUUID();
}

export type TransferBody = {
  from_account_id: unknown;
  to_account_id: unknown;
  amount_cents: unknown;
};

/** Sends POST /transfers. Pass `key: null` to leave the Idempotency-Key header out. */
export async function postTransfer(
  app: FastifyInstance,
  body: TransferBody,
  key: string | null = randomUUID(),
) {
  const response = await app.inject({
    method: 'POST',
    url: '/transfers',
    headers: key === null ? {} : { 'idempotency-key': key },
    payload: body,
  });
  return { status: response.statusCode, body: response.json() };
}

export async function createTenant(input: { balanceCents: number }): Promise<{ tenantId: string; accountId: string }> {
  const { rows: tenants } = await pool.query<{ id: string }>(
    "INSERT INTO tenants (name) VALUES ('Test tenant') RETURNING id",
  );
  const tenantId = tenants[0]!.id;
  const { rows: accounts } = await pool.query<{ id: string }>(
    'INSERT INTO accounts (tenant_id, balance_cents) VALUES ($1, $2) RETURNING id',
    [tenantId, input.balanceCents],
  );
  return { tenantId, accountId: accounts[0]!.id };
}

export async function countBatches(tenantId: string): Promise<number> {
  const { rows } = await pool.query<{ count: number }>(
    'SELECT count(*)::int AS count FROM payout_batches WHERE tenant_id = $1',
    [tenantId],
  );
  return rows[0]!.count;
}

export async function addRowErrors(batchId: string, count: number, externalRef: string, error: string): Promise<void> {
  await pool.query(
    'INSERT INTO batch_row_errors SELECT $1, n, $3, $4 FROM generate_series(1, $2::int) AS n',
    [batchId, count, externalRef, error],
  );
}
