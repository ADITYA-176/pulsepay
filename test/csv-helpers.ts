import { randomUUID } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';

export const CSV_HEADER = 'external_ref,recipient_account_id,amount_cents,updated_at';

export function csvRow(ref: string): string {
  return `${ref},8f14e45f-ceea-467f-a8f0-3c1b2d4e5f60,5000,2026-12-26T10:00:00Z`;
}

export function csvFile(rowCount: number): string {
  return [CSV_HEADER, ...Array.from({ length: rowCount }, (_, i) => csvRow(`ref-${i}`))].join('\n') + '\n';
}

/** Produces the file piece by piece, so the test itself never holds it all in memory. */
export function csvStream(rowCount: number): Readable {
  function* chunks() {
    yield `${CSV_HEADER}\n`;
    for (let start = 0; start < rowCount; start += 5_000) {
      const size = Math.min(5_000, rowCount - start);
      yield Array.from({ length: size }, (_, i) => `${csvRow(`ref-${start + i}`)}\n`).join('');
    }
  }
  return Readable.from(chunks(), { objectMode: false });
}

/** Sends the upload. Pass `null` to leave a header out. */
export async function uploadCsv(
  app: FastifyInstance,
  tenantId: string,
  payload: string | Readable,
  options: { key?: string | null; contentType?: string | null } = {},
) {
  const { key = randomUUID(), contentType = 'text/csv' } = options;
  const headers: Record<string, string> = {};
  if (key !== null) headers['idempotency-key'] = key;
  if (contentType !== null) headers['content-type'] = contentType;

  const response = await app.inject({
    method: 'POST',
    url: `/tenants/${tenantId}/payout-batches`,
    headers,
    payload,
  });
  return { status: response.statusCode, body: response.json() };
}

export async function storedFiles(): Promise<string[]> {
  const names = await readdir(process.env.UPLOAD_DIR!).catch(() => []);
  return names.sort();
}

export async function waitUntil(what: string, check: () => Promise<boolean>, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting until ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
