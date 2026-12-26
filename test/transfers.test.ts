import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/api/app.ts';
import { balanceOf, createAccount, pool, postTransfer, unknownAccountId } from './helpers.ts';

let app: FastifyInstance;
before(() => { app = buildApp({ pool }); });
after(async () => { await app.close(); await pool.end(); });

async function assertBalances(expected: Record<string, number>): Promise<void> {
  for (const [accountId, cents] of Object.entries(expected)) {
    assert.equal(await balanceOf(accountId), cents, `balance of ${accountId}`);
  }
}

describe('transferring money between accounts', () => {
  test('A pays B when both have a positive balance', async () => {
    const a = await createAccount({ balanceCents: 10_000 });
    const b = await createAccount({ balanceCents: 2_000 });

    const res = await postTransfer(app, { from_account_id: a, to_account_id: b, amount_cents: 3_000 });

    assert.equal(res.status, 201);
    assert.ok(res.body.id);
    assert.equal(res.body.from_account_id, a);
    assert.equal(res.body.to_account_id, b);
    assert.equal(res.body.amount_cents, 3_000);
    await assertBalances({ [a]: 7_000, [b]: 5_000 });
  });

  test('rejects an unknown sender with 404 and pays nobody', async () => {
    const b = await createAccount({ balanceCents: 2_000 });

    const res = await postTransfer(app, { from_account_id: unknownAccountId(), to_account_id: b, amount_cents: 500 });

    assert.equal(res.status, 404);
    assert.equal(res.body.error.code, 'ACCOUNT_NOT_FOUND');
    await assertBalances({ [b]: 2_000 });
  });

  test('rejects an unknown receiver with 404 and debits nobody', async () => {
    const a = await createAccount({ balanceCents: 10_000 });

    const res = await postTransfer(app, { from_account_id: a, to_account_id: unknownAccountId(), amount_cents: 500 });

    assert.equal(res.status, 404);
    assert.equal(res.body.error.code, 'ACCOUNT_NOT_FOUND');
    await assertBalances({ [a]: 10_000 });
  });

  test('rejects a transfer larger than the balance with 422', async () => {
    const a = await createAccount({ balanceCents: 1_000 });
    const b = await createAccount({ balanceCents: 0 });

    const res = await postTransfer(app, { from_account_id: a, to_account_id: b, amount_cents: 1_001 });

    assert.equal(res.status, 422);
    assert.equal(res.body.error.code, 'INSUFFICIENT_FUNDS');
    await assertBalances({ [a]: 1_000, [b]: 0 });
  });

  test('two simultaneous transfers from A both succeed when A can afford both', async () => {
    const a = await createAccount({ balanceCents: 10_000 });
    const b = await createAccount({ balanceCents: 0 });
    const c = await createAccount({ balanceCents: 0 });

    const results = await Promise.all([
      postTransfer(app, { from_account_id: a, to_account_id: b, amount_cents: 3_000 }),
      postTransfer(app, { from_account_id: a, to_account_id: c, amount_cents: 4_000 }),
    ]);

    assert.deepEqual(results.map((r) => r.status), [201, 201]);
    await assertBalances({ [a]: 3_000, [b]: 3_000, [c]: 4_000 });
  });

  test('only one of two simultaneous transfers succeeds when A cannot afford both', async () => {
    const a = await createAccount({ balanceCents: 10_000 });
    const b = await createAccount({ balanceCents: 0 });

    const results = await Promise.all([
      postTransfer(app, { from_account_id: a, to_account_id: b, amount_cents: 7_000 }),
      postTransfer(app, { from_account_id: a, to_account_id: b, amount_cents: 7_000 }),
    ]);

    assert.deepEqual(results.map((r) => r.status).sort(), [201, 422]);
    await assertBalances({ [a]: 3_000, [b]: 7_000 });
  });

  test('a retry with the same key and payload returns the original response and pays once', async () => {
    const a = await createAccount({ balanceCents: 10_000 });
    const b = await createAccount({ balanceCents: 0 });
    const body = { from_account_id: a, to_account_id: b, amount_cents: 3_000 };
    const key = randomUUID();

    const first = await postTransfer(app, body, key);
    const retry = await postTransfer(app, body, key);

    assert.equal(first.status, 201);
    assert.deepEqual(retry, first);
    await assertBalances({ [a]: 7_000, [b]: 3_000 });
  });
});

describe('idempotency', () => {
  test('the same key with a different payload returns 409 and moves nothing more', async () => {
    const a = await createAccount({ balanceCents: 10_000 });
    const b = await createAccount({ balanceCents: 0 });
    const key = randomUUID();

    const first = await postTransfer(app, { from_account_id: a, to_account_id: b, amount_cents: 3_000 }, key);
    const second = await postTransfer(app, { from_account_id: a, to_account_id: b, amount_cents: 4_000 }, key);

    assert.equal(first.status, 201);
    assert.equal(second.status, 409);
    assert.equal(second.body.error.code, 'IDEMPOTENCY_KEY_REUSED');
    await assertBalances({ [a]: 7_000, [b]: 3_000 });
  });

  test('the same fields in a different order count as the same payload', async () => {
    const a = await createAccount({ balanceCents: 10_000 });
    const b = await createAccount({ balanceCents: 0 });
    const key = randomUUID();

    const first = await postTransfer(app, { from_account_id: a, to_account_id: b, amount_cents: 3_000 }, key);
    const retry = await postTransfer(app, { amount_cents: 3_000, to_account_id: b, from_account_id: a }, key);

    assert.equal(first.status, 201);
    assert.deepEqual(retry, first);
    await assertBalances({ [a]: 7_000, [b]: 3_000 });
  });

  test('ten simultaneous requests with the same key pay once and all get the same response', async () => {
    const a = await createAccount({ balanceCents: 10_000 });
    const b = await createAccount({ balanceCents: 0 });
    const body = { from_account_id: a, to_account_id: b, amount_cents: 1_000 };
    const key = randomUUID();

    const results = await Promise.all(Array.from({ length: 10 }, () => postTransfer(app, body, key)));

    assert.equal(results[0]?.status, 201);
    for (const result of results) assert.deepEqual(result, results[0]);
    await assertBalances({ [a]: 9_000, [b]: 1_000 });
  });

  test('two different keys with the same payload are two separate transfers', async () => {
    const a = await createAccount({ balanceCents: 10_000 });
    const b = await createAccount({ balanceCents: 0 });
    const body = { from_account_id: a, to_account_id: b, amount_cents: 3_000 };

    const first = await postTransfer(app, body);
    const second = await postTransfer(app, body);

    assert.deepEqual([first.status, second.status], [201, 201]);
    assert.notEqual(first.body.id, second.body.id);
    await assertBalances({ [a]: 4_000, [b]: 6_000 });
  });

  test('retrying an insufficient-funds failure returns the same failure, even after A is topped up', async () => {
    const a = await createAccount({ balanceCents: 1_000 });
    const b = await createAccount({ balanceCents: 5_000 });
    const body = { from_account_id: a, to_account_id: b, amount_cents: 3_000 };
    const key = randomUUID();

    const first = await postTransfer(app, body, key);
    const topUp = await postTransfer(app, { from_account_id: b, to_account_id: a, amount_cents: 5_000 });
    const retry = await postTransfer(app, body, key);

    assert.equal(first.status, 422);
    assert.equal(topUp.status, 201);
    assert.deepEqual(retry, first);
    await assertBalances({ [a]: 6_000, [b]: 0 });
  });

  test('a missing Idempotency-Key returns 400', async () => {
    const a = await createAccount({ balanceCents: 10_000 });
    const b = await createAccount({ balanceCents: 0 });

    const res = await postTransfer(app, { from_account_id: a, to_account_id: b, amount_cents: 3_000 }, null);

    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, 'IDEMPOTENCY_KEY_REQUIRED');
    await assertBalances({ [a]: 10_000, [b]: 0 });
  });
});

describe('input validation', () => {
  for (const amount of [0, -100, 10.5, '100', null, Number.MAX_SAFE_INTEGER + 1]) {
    test(`amount_cents ${JSON.stringify(amount)} returns 400`, async () => {
      const a = await createAccount({ balanceCents: 10_000 });
      const b = await createAccount({ balanceCents: 0 });

      const res = await postTransfer(app, { from_account_id: a, to_account_id: b, amount_cents: amount });

      assert.equal(res.status, 400);
      assert.equal(res.body.error.code, 'INVALID_REQUEST');
      await assertBalances({ [a]: 10_000, [b]: 0 });
    });
  }

  test('a malformed account ID returns 400', async () => {
    const b = await createAccount({ balanceCents: 0 });

    const res = await postTransfer(app, { from_account_id: 'not-an-id', to_account_id: b, amount_cents: 100 });

    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, 'INVALID_REQUEST');
  });

  test('a transfer from an account to itself returns 400', async () => {
    const a = await createAccount({ balanceCents: 10_000 });

    const res = await postTransfer(app, { from_account_id: a, to_account_id: a, amount_cents: 100 });

    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, 'INVALID_REQUEST');
    await assertBalances({ [a]: 10_000 });
  });
});

describe('balances and concurrency', () => {
  test('A can send its entire balance and end at exactly zero', async () => {
    const a = await createAccount({ balanceCents: 1_000 });
    const b = await createAccount({ balanceCents: 0 });

    const res = await postTransfer(app, { from_account_id: a, to_account_id: b, amount_cents: 1_000 });

    assert.equal(res.status, 201);
    await assertBalances({ [a]: 0, [b]: 1_000 });
  });

  test('50 simultaneous opposing transfers finish without deadlock and keep the total', { timeout: 15_000 }, async () => {
    const a = await createAccount({ balanceCents: 100_000 });
    const b = await createAccount({ balanceCents: 100_000 });

    const results = await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        i % 2 === 0
          ? postTransfer(app, { from_account_id: a, to_account_id: b, amount_cents: 300 })
          : postTransfer(app, { from_account_id: b, to_account_id: a, amount_cents: 100 }),
      ),
    );

    assert.ok(results.every((r) => r.status === 201));
    await assertBalances({ [a]: 95_000, [b]: 105_000 });
  });

  test('20 simultaneous transfers from A never overdraw it', async () => {
    const a = await createAccount({ balanceCents: 5_000 });
    const b = await createAccount({ balanceCents: 0 });

    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        postTransfer(app, { from_account_id: a, to_account_id: b, amount_cents: 1_000 }),
      ),
    );

    assert.equal(results.filter((r) => r.status === 201).length, 5);
    assert.equal(results.filter((r) => r.status === 422).length, 15);
    await assertBalances({ [a]: 0, [b]: 5_000 });
  });
});
