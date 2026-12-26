import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { withTransaction } from './db.ts';

export type ApiResponse = { status: number; body: unknown };

/** `parts` must be in a fixed order, so equal requests always give equal hashes. */
export function hashRequest(parts: readonly (string | number)[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

/**
 * Runs `handler` at most once per key. The key, the response and everything the handler
 * writes commit in one transaction, so a crash can never save one without the others.
 */
export async function withIdempotency(
  pool: Pool,
  request: { key: string; hash: string },
  handler: (client: PoolClient) => Promise<ApiResponse>,
): Promise<ApiResponse> {
  return withTransaction(pool, async (client) => {
    // If another request holds this key, the insert waits until that request finishes.
    const claimed = await client.query(
      `INSERT INTO idempotency_keys (key, request_hash) VALUES ($1, $2)
       ON CONFLICT (key) DO NOTHING`,
      [request.key, request.hash],
    );

    if (claimed.rowCount === 0) {
      const { rows } = await client.query(
        'SELECT request_hash, response_status, response_body FROM idempotency_keys WHERE key = $1',
        [request.key],
      );
      const saved = rows[0];
      if (saved.request_hash !== request.hash) {
        return errorResponse(409, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was used with a different request');
      }
      return { status: saved.response_status, body: saved.response_body };
    }

    const response = await handler(client);
    await client.query(
      'UPDATE idempotency_keys SET response_status = $2, response_body = $3 WHERE key = $1',
      [request.key, response.status, JSON.stringify(response.body)],
    );
    return response;
  });
}

export function errorResponse(status: number, code: string, message: string): ApiResponse {
  return { status, body: { error: { code, message } } };
}
