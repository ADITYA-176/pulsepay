import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/api/app.ts';
import { createAccount, createTenant, pool, postTransfer } from './helpers.ts';

let app: FastifyInstance;
before(() => { app = buildApp({ pool }); });
after(async () => { await app.close(); await pool.end(); });

async function get(url: string) {
  const response = await app.inject({ method: 'GET', url });
  return { status: response.statusCode, body: response.json() };
}

describe('GET /tenants/:id/accounts', () => {
  test("returns the tenant's wallet with its ID and balance", async () => {
    const { tenantId, accountId } = await createTenant({ balanceCents: 12_345 });

    const res = await get(`/tenants/${tenantId}/accounts`);

    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { accounts: [{ id: accountId, balance_cents: 12_345 }] });
  });

  test("never includes another tenant's wallet", async () => {
    const first = await createTenant({ balanceCents: 100 });
    const second = await createTenant({ balanceCents: 200 });

    const res = await get(`/tenants/${first.tenantId}/accounts`);

    assert.deepEqual(res.body.accounts.map((a: { id: string }) => a.id), [first.accountId]);
    assert.ok(!JSON.stringify(res.body).includes(second.accountId));
  });

  test('returns 404 for a tenant that does not exist', async () => {
    const res = await get(`/tenants/${randomUUID()}/accounts`);

    assert.equal(res.status, 404);
    assert.equal(res.body.error.code, 'TENANT_NOT_FOUND');
  });

  test('returns 400 for a malformed tenant ID', async () => {
    const res = await get('/tenants/not-an-id/accounts');

    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, 'INVALID_REQUEST');
  });
});

describe('GET /system/balance', () => {
  test('adds up every account, with or without a tenant', async () => {
    const before = await get('/system/balance');
    await createTenant({ balanceCents: 1_000 });
    await createAccount({ balanceCents: 234 });
    const after = await get('/system/balance');

    assert.equal(before.status, 200);
    assert.equal(after.body.total_balance_cents - before.body.total_balance_cents, 1_234);
  });

  test('stays the same during and after 50 simultaneous transfers', async () => {
    const a = await createAccount({ balanceCents: 100_000 });
    const b = await createAccount({ balanceCents: 100_000 });
    const before = await get('/system/balance');

    const transfers = Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        postTransfer(app, i % 2 === 0
          ? { from_account_id: a, to_account_id: b, amount_cents: 300 }
          : { from_account_id: b, to_account_id: a, amount_cents: 100 }),
      ),
    );
    const during = await Promise.all(Array.from({ length: 10 }, () => get('/system/balance')));
    const results = await transfers;
    const after = await get('/system/balance');

    assert.equal(before.status, 200);
    assert.ok(results.every((r) => r.status === 201));
    for (const reading of [...during, after]) assert.deepEqual(reading, before);
  });
});
