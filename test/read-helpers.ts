import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { pool } from './helpers.ts';

export type NewPayout = {
  to: string;
  cents?: number;
  status?: 'CREATED' | 'SETTLED' | 'FAILED';
  /** Anything PostgreSQL reads as a timestamp. */
  createdAt?: string;
};

/** Saves payouts directly, without moving money, so tests can control when they were created. */
export async function addPayouts(tenantId: string, payouts: NewPayout[]): Promise<string[]> {
  const batchId = randomUUID();
  await pool.query(
    "INSERT INTO payout_batches (id, tenant_id, status, total_rows) VALUES ($1, $2, 'COMPLETED', $3)",
    [batchId, tenantId, payouts.length],
  );
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO payouts (tenant_id, batch_id, external_ref, recipient_account_id, amount_cents, fee_cents, status, created_at, updated_at)
     SELECT $1, $2, gen_random_uuid()::text, p.recipient, p.cents, 0, p.status, coalesce(p.created_at, now()), now()
     FROM unnest($3::uuid[], $4::bigint[], $5::text[], $6::timestamptz[]) AS p (recipient, cents, status, created_at)
     RETURNING id`,
    [
      tenantId, batchId,
      payouts.map((payout) => payout.to),
      payouts.map((payout) => payout.cents ?? 100),
      payouts.map((payout) => payout.status ?? 'SETTLED'),
      payouts.map((payout) => payout.createdAt ?? null),
    ],
  );
  return rows.map((row) => row.id);
}

export async function get(app: FastifyInstance, url: string) {
  const response = await app.inject({ method: 'GET', url });
  return { status: response.statusCode, body: response.json() };
}

/** Follows next_cursor to the end and returns the payout IDs of each page. */
export async function readAllPages(
  app: FastifyInstance,
  tenantId: string,
  limit: number,
  betweenPages: () => Promise<unknown> = async () => {},
): Promise<string[][]> {
  const pages: string[][] = [];
  let cursor: string | null = null;
  do {
    const query: string = cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`;
    const res = await get(app, `/tenants/${tenantId}/payouts?limit=${limit}${query}`);
    if (res.status !== 200) throw new Error(`Page ${pages.length + 1} returned ${res.status}`);
    pages.push(res.body.payouts.map((payout: { id: string }) => payout.id));
    cursor = res.body.next_cursor;
    await betweenPages();
  } while (cursor !== null);
  return pages;
}

/** The same pool, but counts the queries that read payouts. */
export function countPayoutQueries(real: Pool): { pool: Pool; count: () => number } {
  let count = 0;
  const counting = new Proxy(real, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        if (property === 'query' && /\bpayouts\b/.test(String(args[0]))) count++;
        return value.apply(target, args);
      };
    },
  });
  return { pool: counting, count: () => count };
}
