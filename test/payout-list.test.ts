import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { after, before, describe, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/api/app.ts';
import { processNextBatch } from '../src/worker/process-batch.ts';
import { uploadCsv } from './csv-helpers.ts';
import { createAccount, createTenant, pool } from './helpers.ts';
import { addPayouts, get, readAllPages } from './read-helpers.ts';
import { clearQueue, csvOf } from './worker-helpers.ts';

let app: FastifyInstance;
let to: string;
before(async () => {
  app = buildApp({ pool });
  to = await createAccount({ balanceCents: 0 });
});
after(async () => {
  await app.close();
  await pool.end();
  await rm('uploads/test', { recursive: true, force: true });
});

const newTenant = async () => (await createTenant({ balanceCents: 0 })).tenantId;
const repeat = (count: number) => Array.from({ length: count }, () => ({ to }));

function assertEachOnce(actual: string[], expected: string[]): void {
  assert.equal(new Set(actual).size, actual.length, 'no payout appears twice');
  const seen = new Set(actual);
  assert.deepEqual(expected.filter((id) => !seen.has(id)), [], 'no payout is skipped');
}

describe('GET /tenants/:id/payouts', () => {
  test('returns the newest payouts first with their details', async () => {
    const tenantId = await newTenant();
    const [older, newer] = await addPayouts(tenantId, [
      { to, cents: 100, status: 'FAILED', createdAt: '2026-12-01T10:00:00Z' },
      { to, cents: 200, createdAt: '2026-12-02T10:00:00Z' },
    ]);

    const res = await get(app, `/tenants/${tenantId}/payouts`);

    assert.equal(res.status, 200);
    assert.deepEqual(res.body.payouts.map((payout: { id: string }) => payout.id), [newer, older]);
    const [payout] = res.body.payouts;
    assert.ok(payout.external_ref && payout.batch_id && payout.updated_at);
    assert.deepEqual(
      [payout.recipient_account_id, payout.amount_cents, payout.fee_cents, payout.status, payout.failure_reason, payout.created_at],
      [to, 200, 0, 'SETTLED', null, '2026-12-02T10:00:00.000Z'],
    );
  });

  test('returns 50 payouts by default and up to 100 on request', async () => {
    const tenantId = await newTenant();
    await addPayouts(tenantId, repeat(120));

    assert.equal((await get(app, `/tenants/${tenantId}/payouts`)).body.payouts?.length, 50);
    assert.equal((await get(app, `/tenants/${tenantId}/payouts?limit=100`)).body.payouts?.length, 100);
  });

  test('following the cursor returns every payout exactly once', async () => {
    const tenantId = await newTenant();
    const ids = await addPayouts(
      tenantId,
      Array.from({ length: 25 }, (_, i) => ({ to, createdAt: new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString() })),
    );

    const pages = await readAllPages(app, tenantId, 10);

    assert.deepEqual(pages.map((page) => page.length), [10, 10, 5]);
    assert.deepEqual(pages.flat(), ids.toReversed());
  });

  test('ends without an extra empty page when the last page is full', async () => {
    const tenantId = await newTenant();
    await addPayouts(tenantId, repeat(20));

    assert.deepEqual((await readAllPages(app, tenantId, 10)).map((page) => page.length), [10, 10]);
  });

  test('payouts created at the same instant are not lost between pages', async () => {
    const tenantId = await newTenant();
    const ids = await addPayouts(tenantId, repeat(25).map((payout) => ({ ...payout, createdAt: '2026-12-01T10:00:00Z' })));

    assertEachOnce((await readAllPages(app, tenantId, 10)).flat(), ids);
  });

  test('payouts created microseconds apart are not lost between pages', async () => {
    const tenantId = await newTenant();
    // JavaScript dates only keep milliseconds, which would make these look identical.
    const ids = await addPayouts(
      tenantId,
      Array.from({ length: 9 }, (_, i) => ({ to, createdAt: `2026-12-01T10:00:00.12345${i}Z` })),
    );

    assert.deepEqual((await readAllPages(app, tenantId, 1)).flat(), ids.toReversed());
  });

  test('new payouts arriving between pages do not skip or repeat existing ones', async () => {
    const tenantId = await newTenant();
    const existing = await addPayouts(tenantId, repeat(95));

    const pages = await readAllPages(app, tenantId, 10, () => addPayouts(tenantId, repeat(7)));

    assert.deepEqual(pages.flat().toSorted(), existing.toSorted());
  });

  test('paging while the worker processes a new batch does not skip or repeat rows', { timeout: 30_000 }, async () => {
    await clearQueue();
    const { tenantId } = await createTenant({ balanceCents: 1_000_000 });
    const existing = await addPayouts(tenantId, repeat(1_000));
    const file = csvOf(Array.from({ length: 5_000 }, (_, i) => ({ ref: `R${i}`, to, cents: 100 })));
    assert.equal((await uploadCsv(app, tenantId, file)).status, 202);

    let working = true;
    const processing = processNextBatch(pool).finally(() => { working = false; });
    let passes = 0;
    try {
      do {
        assertEachOnce((await readAllPages(app, tenantId, 100)).flat(), existing);
        passes++;
      } while (working);
    } finally {
      await processing;
    }

    assert.ok(passes >= 1);
    assert.equal((await readAllPages(app, tenantId, 100)).flat().length, 6_000);
  });

  test("never returns another tenant's payouts, even with that tenant's cursor", async () => {
    const [first, second] = [await newTenant(), await newTenant()];
    await addPayouts(first, repeat(5));
    const own = await addPayouts(second, repeat(5));
    const { body } = await get(app, `/tenants/${first}/payouts?limit=2`);

    const all = await readAllPages(app, second, 10);
    const withForeignCursor = await get(app, `/tenants/${second}/payouts?cursor=${encodeURIComponent(body.next_cursor)}`);

    assertEachOnce(all.flat(), own);
    assert.equal(all.flat().length, 5);
    assert.equal(withForeignCursor.status, 200);
    for (const payout of withForeignCursor.body.payouts) assert.ok(own.includes(payout.id));
  });

  test('a tenant without payouts gets an empty list and no cursor', async () => {
    const res = await get(app, `/tenants/${await newTenant()}/payouts`);

    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { payouts: [], next_cursor: null });
  });

  for (const query of ['limit=0', 'limit=-1', 'limit=101', 'limit=1.5', 'limit=abc', 'cursor=', 'cursor=nonsense', 'cursor=eyJhIjoxfQ']) {
    test(`?${query} returns 400`, async () => {
      const res = await get(app, `/tenants/${await newTenant()}/payouts?${query}`);

      assert.equal(res.status, 400);
      assert.equal(res.body.error.code, 'INVALID_REQUEST');
    });
  }

  test('an unknown tenant returns 404 and a malformed ID returns 400', async () => {
    const unknown = await get(app, `/tenants/${randomUUID()}/payouts`);
    const malformed = await get(app, '/tenants/not-an-id/payouts');

    assert.deepEqual([unknown.status, unknown.body.error.code], [404, 'TENANT_NOT_FOUND']);
    assert.deepEqual([malformed.status, malformed.body.error.code], [400, 'INVALID_REQUEST']);
  });
});
