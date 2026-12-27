import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import type { ClientRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/api/app.ts';
import { CSV_HEADER, csvFile, csvRow, csvStream, storedFiles, uploadCsv, waitUntil } from './csv-helpers.ts';
import { addRowErrors, countBatches, createTenant, pool } from './helpers.ts';

let app: FastifyInstance;
before(() => { app = buildApp({ pool }); });
after(async () => {
  await app.close();
  await pool.end();
  await rm('uploads/test', { recursive: true, force: true });
});

async function newTenant(): Promise<string> {
  return (await createTenant({ balanceCents: 0 })).tenantId;
}

async function getBatch(id: string) {
  const response = await app.inject({ method: 'GET', url: `/payout-batches/${id}` });
  return { status: response.statusCode, body: response.json() };
}

/** A rejected upload must return the error and leave no batch and no file behind. */
async function assertRejected(
  upload: (tenantId: string) => ReturnType<typeof uploadCsv>,
  expected: { status: number; code: string; message?: RegExp },
): Promise<void> {
  const tenantId = await newTenant();
  const filesBefore = await storedFiles();

  const res = await upload(tenantId);

  assert.equal(res.status, expected.status);
  assert.equal(res.body.error.code, expected.code);
  assert.ok(res.body.error.message);
  if (expected.message) assert.match(res.body.error.message, expected.message);
  assert.deepEqual(await storedFiles(), filesBefore);
  assert.equal(await countBatches(tenantId), 0);
}

describe('uploading a payout CSV', () => {
  test('accepts a valid file with 202 and creates a pending batch', async () => {
    const tenantId = await newTenant();
    const filesBefore = await storedFiles();

    const res = await uploadCsv(app, tenantId, csvFile(3));

    assert.equal(res.status, 202);
    assert.ok(res.body.id);
    assert.equal(res.body.tenant_id, tenantId);
    assert.equal(res.body.status, 'PENDING');
    assert.equal(res.body.total_rows, 3);
    assert.equal((await storedFiles()).length, filesBefore.length + 1);
    assert.equal(await countBatches(tenantId), 1);
  });

  test('accepts a file that contains invalid rows, because rows are checked later', async () => {
    const file = [CSV_HEADER, csvRow('good'), ',not-an-id,-5,yesterday', 'too,few'].join('\n');

    const res = await uploadCsv(app, await newTenant(), file);

    assert.equal(res.status, 202);
    assert.equal(res.body.total_rows, 3);
  });

  test('accepts Windows line endings, a byte order mark and a charset, as Excel produces', async () => {
    const file = `\uFEFF${csvFile(2).replaceAll('\n', '\r\n')}`;

    const res = await uploadCsv(app, await newTenant(), file, { contentType: 'text/csv; charset=utf-8' });

    assert.equal(res.status, 202);
    assert.equal(res.body.total_rows, 2);
  });

  test('accepts the columns in a different order', async () => {
    const file = 'amount_cents,updated_at,external_ref,recipient_account_id\n'
      + '5000,2026-12-26T10:00:00Z,ref-1,8f14e45f-ceea-467f-a8f0-3c1b2d4e5f60\n';

    assert.equal((await uploadCsv(app, await newTenant(), file)).status, 202);
  });
});

describe('rejecting a bad upload', () => {
  for (const contentType of ['application/json', 'application/pdf', null]) {
    test(`content type ${contentType ?? '(missing)'} returns 415`, async () => {
      await assertRejected(
        (tenantId) => uploadCsv(app, tenantId, csvFile(1), { contentType }),
        { status: 415, code: 'UNSUPPORTED_FILE_TYPE' },
      );
    });
  }

  test('an empty file returns 400', async () => {
    await assertRejected((tenantId) => uploadCsv(app, tenantId, ''), { status: 400, code: 'EMPTY_FILE' });
  });

  test('a header with no rows returns 400', async () => {
    await assertRejected(
      (tenantId) => uploadCsv(app, tenantId, `${CSV_HEADER}\n`),
      { status: 400, code: 'EMPTY_FILE' },
    );
  });

  test('missing columns return 400 and are named in the message', async () => {
    await assertRejected(
      (tenantId) => uploadCsv(app, tenantId, 'external_ref,recipient_account_id\nref-1,abc\n'),
      { status: 400, code: 'INVALID_CSV_HEADER', message: /amount_cents.*updated_at/ },
    );
  });

  test('an unknown column returns 400 and is named in the message', async () => {
    await assertRejected(
      (tenantId) => uploadCsv(app, tenantId, `${CSV_HEADER},notes\n${csvRow('ref-1')},hello\n`),
      { status: 400, code: 'INVALID_CSV_HEADER', message: /notes/ },
    );
  });

  test('a repeated column returns 400 and is named in the message', async () => {
    await assertRejected(
      (tenantId) => uploadCsv(app, tenantId, `${CSV_HEADER},amount_cents\n${csvRow('ref-1')},5000\n`),
      { status: 400, code: 'INVALID_CSV_HEADER', message: /amount_cents/ },
    );
  });

  test('a file that is not really a CSV returns 400', async () => {
    await assertRejected(
      (tenantId) => uploadCsv(app, tenantId, '%PDF-1.7\n1 0 obj\n'),
      { status: 400, code: 'INVALID_CSV_HEADER' },
    );
  });

  test('a missing Idempotency-Key returns 400', async () => {
    await assertRejected(
      (tenantId) => uploadCsv(app, tenantId, csvFile(1), { key: null }),
      { status: 400, code: 'IDEMPOTENCY_KEY_REQUIRED' },
    );
  });

  test('an unknown tenant returns 404 and stores no file', async () => {
    const filesBefore = await storedFiles();

    const res = await uploadCsv(app, randomUUID(), csvFile(1));

    assert.equal(res.status, 404);
    assert.equal(res.body.error.code, 'TENANT_NOT_FOUND');
    assert.deepEqual(await storedFiles(), filesBefore);
  });

  test('a malformed tenant ID returns 400', async () => {
    const res = await uploadCsv(app, 'not-an-id', csvFile(1));

    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, 'INVALID_REQUEST');
  });
});

describe('the 500,000-row limit', () => {
  test('exactly 500,000 rows are accepted', { timeout: 30_000 }, async () => {
    const res = await uploadCsv(app, await newTenant(), csvStream(500_000));

    assert.equal(res.status, 202);
    assert.equal(res.body.total_rows, 500_000);
  });

  test('500,001 rows return 413', { timeout: 30_000 }, async () => {
    await assertRejected(
      (tenantId) => uploadCsv(app, tenantId, csvStream(500_001)),
      { status: 413, code: 'TOO_MANY_ROWS', message: /500,?000/ },
    );
  });
});

describe('retrying an upload', () => {
  test('the same key and file return the original response and create one batch', async () => {
    const tenantId = await newTenant();
    const filesBefore = await storedFiles();
    const key = randomUUID();

    const first = await uploadCsv(app, tenantId, csvFile(3), { key });
    const retry = await uploadCsv(app, tenantId, csvFile(3), { key });

    assert.equal(first.status, 202);
    assert.deepEqual(retry, first);
    assert.equal(await countBatches(tenantId), 1);
    assert.equal((await storedFiles()).length, filesBefore.length + 1);
  });

  test('five simultaneous uploads with the same key create one batch', async () => {
    const tenantId = await newTenant();
    const filesBefore = await storedFiles();
    const key = randomUUID();

    const results = await Promise.all(
      Array.from({ length: 5 }, () => uploadCsv(app, tenantId, csvFile(3), { key })),
    );

    assert.equal(results[0]?.status, 202);
    for (const result of results) assert.deepEqual(result, results[0]);
    assert.equal(await countBatches(tenantId), 1);
    assert.equal((await storedFiles()).length, filesBefore.length + 1);
  });

  test('the same key with a different file returns 409', async () => {
    const tenantId = await newTenant();
    const key = randomUUID();

    const first = await uploadCsv(app, tenantId, csvFile(3), { key });
    const second = await uploadCsv(app, tenantId, csvFile(4), { key });

    assert.equal(first.status, 202);
    assert.equal(second.status, 409);
    assert.equal(second.body.error.code, 'IDEMPOTENCY_KEY_REUSED');
    assert.equal(await countBatches(tenantId), 1);
  });

  test('the same key and file for a different tenant returns 409', async () => {
    const key = randomUUID();
    const secondTenant = await newTenant();

    const first = await uploadCsv(app, await newTenant(), csvFile(3), { key });
    const second = await uploadCsv(app, secondTenant, csvFile(3), { key });

    assert.equal(first.status, 202);
    assert.equal(second.status, 409);
    assert.equal(await countBatches(secondTenant), 0);
  });

  test('an upload cut off halfway leaves nothing behind and can be retried with the same key', async () => {
    // Needs a real connection to break, so this test uses its own listening server.
    const server = buildApp({ pool });
    await server.listen({ port: 0, host: '127.0.0.1' });
    let upload: ClientRequest | undefined;
    try {
      const tenantId = await newTenant();
      const filesBefore = await storedFiles();
      const key = randomUUID();
      upload = httpRequest({
        port: (server.server.address() as AddressInfo).port,
        host: '127.0.0.1',
        method: 'POST',
        path: `/tenants/${tenantId}/payout-batches`,
        headers: { 'content-type': 'text/csv', 'idempotency-key': key },
      });
      upload.on('error', () => {}); // Expected: we break the connection ourselves.
      upload.write(csvFile(1_000));
      await waitUntil('the server starts saving the file', async () => (await storedFiles()).length > filesBefore.length);

      upload.destroy();

      await waitUntil('the partial file is deleted', async () => (await storedFiles()).length === filesBefore.length);
      assert.equal(await countBatches(tenantId), 0);
      assert.equal((await uploadCsv(app, tenantId, csvFile(1_000), { key })).status, 202);
    } finally {
      upload?.destroy(); // An open connection would keep the server from closing.
      await server.close();
    }
  });
});

describe('GET /payout-batches/:id', () => {
  test('shows the progress of a batch that has not started', async () => {
    const tenantId = await newTenant();
    const { body: created } = await uploadCsv(app, tenantId, csvFile(3));

    const res = await getBatch(created.id);

    assert.equal(res.status, 200);
    assert.equal(res.body.id, created.id);
    assert.equal(res.body.tenant_id, tenantId);
    assert.equal(res.body.status, 'PENDING');
    assert.equal(res.body.total_rows, 3);
    assert.equal(res.body.processed_rows, 0);
    assert.equal(res.body.error_rows, 0);
    assert.equal(res.body.rows_per_second, 0);
  });

  test('returns 404 for a batch that does not exist', async () => {
    const res = await getBatch(randomUUID());

    assert.equal(res.status, 404);
    assert.equal(res.body.error.code, 'BATCH_NOT_FOUND');
  });

  test('returns 400 for a malformed batch ID', async () => {
    const res = await getBatch('not-an-id');

    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, 'INVALID_REQUEST');
  });
});

describe('GET /payout-batches/:id/errors.csv', () => {
  test('downloads a CSV with only the header when there are no errors', async () => {
    const { body: created } = await uploadCsv(app, await newTenant(), csvFile(3));

    const res = await app.inject({ method: 'GET', url: `/payout-batches/${created.id}/errors.csv` });

    assert.equal(res.statusCode, 200);
    assert.match(String(res.headers['content-type']), /^text\/csv/);
    assert.match(String(res.headers['content-disposition']), /^attachment/);
    assert.equal(res.body.trim(), 'row_number,external_ref,error');
  });

  test('includes every error once and in order, and quotes commas and quotes', async () => {
    const { body: created } = await uploadCsv(app, await newTenant(), csvFile(3));
    await addRowErrors(created.id, 2_500, 'EMP,"42"', 'bad amount');

    const res = await app.inject({ method: 'GET', url: `/payout-batches/${created.id}/errors.csv` });

    const lines = res.body.trim().split('\n').slice(1);
    assert.deepEqual(lines, Array.from({ length: 2_500 }, (_, i) => `${i + 1},"EMP,""42""",bad amount`));
  });

  test('returns 404 for a batch that does not exist', async () => {
    const res = await app.inject({ method: 'GET', url: `/payout-batches/${randomUUID()}/errors.csv` });

    assert.equal(res.statusCode, 404);
    assert.equal(res.json().error.code, 'BATCH_NOT_FOUND');
  });
});
