import type { PoolClient } from 'pg';
import { errorResponse } from './idempotency.ts';
import type { ApiResponse } from './idempotency.ts';

export type TransferInput = { fromAccountId: string; toAccountId: string; amountCents: number };

/** Must run inside a transaction: the row locks last until it ends. */
export async function transferFunds(client: PoolClient, input: TransferInput): Promise<ApiResponse> {
  const { fromAccountId, toAccountId, amountCents } = input;

  // Always lock in ID order, so opposing transfers (A to B, B to A) cannot deadlock.
  // NO KEY: the worker's inserts reference accounts, and a plain FOR UPDATE would block them.
  const { rows: accounts } = await client.query<{ id: string; balance_cents: string }>(
    'SELECT id, balance_cents FROM accounts WHERE id = ANY($1::uuid[]) ORDER BY id FOR NO KEY UPDATE',
    [[fromAccountId, toAccountId]],
  );
  const sender = accounts.find((account) => account.id === fromAccountId);
  const receiver = accounts.find((account) => account.id === toAccountId);
  if (!sender) return errorResponse(404, 'ACCOUNT_NOT_FOUND', 'The sender account does not exist');
  if (!receiver) return errorResponse(404, 'ACCOUNT_NOT_FOUND', 'The receiver account does not exist');

  // PostgreSQL returns bigint as a string; BigInt compares it without losing precision.
  if (BigInt(sender.balance_cents) < BigInt(amountCents)) {
    return errorResponse(422, 'INSUFFICIENT_FUNDS', 'The sender does not have enough money');
  }

  await client.query('UPDATE accounts SET balance_cents = balance_cents - $2 WHERE id = $1', [fromAccountId, amountCents]);
  await client.query('UPDATE accounts SET balance_cents = balance_cents + $2 WHERE id = $1', [toAccountId, amountCents]);
  const { rows } = await client.query<{ id: string; created_at: Date }>(
    `INSERT INTO transfers (from_account_id, to_account_id, amount_cents)
     VALUES ($1, $2, $3) RETURNING id, created_at`,
    [fromAccountId, toAccountId, amountCents],
  );

  return {
    status: 201,
    body: {
      id: rows[0]!.id,
      from_account_id: fromAccountId,
      to_account_id: toAccountId,
      amount_cents: amountCents,
      created_at: rows[0]!.created_at.toISOString(),
    },
  };
}
