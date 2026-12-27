import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/api/app.ts';
import { createAccount, createTenant, pool } from './helpers.ts';
import { addPayouts, countPayoutQueries, get } from './read-helpers.ts';

let app: FastifyInstance;
let to: string;
before(async () => {
  app = buildApp({ pool });
  to = await createAccount({ balanceCents: 0 });
});
after(async () => { await app.close(); await pool.end(); });

const newTenant = async () => (await createTenant({ balanceCents: 0 })).tenantId;
const analytics = (tenantId: string, from = app) => get(from, `/tenants/${tenantId}/analytics`);
const ago = (milliseconds: number) => new Date(Date.now() - milliseconds).toISOString();
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

describe('GET /tenants/:id/analytics', () => {
  test('returns the settled volume and the share of payouts that failed', async () => {
    const tenantId = await newTenant();
    await addPayouts(tenantId, [
      { to, cents: 1_000 },
      { to, cents: 2_000 },
      { to, cents: 500 },
      { to, cents: 9_999, status: 'FAILED' },
      { to, cents: 7_777, status: 'CREATED' },
    ]);

    const res = await analytics(tenantId);

    assert.equal(res.status, 200);
    assert.equal(res.body.total_volume_cents, 3_500);
    assert.equal(res.body.failure_rate, 0.25);
  });

  test('returns the 10 recipients who received the most, highest first', async () => {
    const tenantId = await newTenant();
    const accounts = await Promise.all(Array.from({ length: 12 }, () => createAccount({ balanceCents: 0 })));
    await addPayouts(tenantId, [
      ...accounts.map((account, i) => ({ to: account, cents: (i + 1) * 100 })),
      { to: accounts[0]!, cents: 5_000 }, // 5,100 in total: moves from last place to first
      { to: accounts[1]!, cents: 90_000, status: 'FAILED' as const }, // failed, so it does not count
    ]);

    const { body } = await analytics(tenantId);

    assert.deepEqual(body.top_recipients, [
      { recipient_account_id: accounts[0], total_cents: 5_100 },
      ...[11, 10, 9, 8, 7, 6, 5, 4, 3].map((i) => ({ recipient_account_id: accounts[i], total_cents: (i + 1) * 100 })),
    ]);
  });

  test('covers only the last 24 hours', async () => {
    const tenantId = await newTenant();
    await addPayouts(tenantId, [
      { to, cents: 100, createdAt: ago(DAY - MINUTE) },
      { to, cents: 5_000, createdAt: ago(DAY + MINUTE) },
      { to, status: 'FAILED', createdAt: ago(DAY + MINUTE) },
    ]);

    assert.deepEqual((await analytics(tenantId)).body, {
      total_volume_cents: 100,
      failure_rate: 0,
      top_recipients: [{ recipient_account_id: to, total_cents: 100 }],
    });
  });

  test('keeps tenants apart, including in the cache', async () => {
    const [first, second] = [await newTenant(), await newTenant()];
    await addPayouts(first, [{ to, cents: 100 }]);
    await addPayouts(second, [{ to, cents: 200 }]);

    assert.equal((await analytics(first)).body.total_volume_cents, 100);
    assert.equal((await analytics(second)).body.total_volume_cents, 200);
    assert.equal((await analytics(first)).body.total_volume_cents, 100);
  });

  test('a tenant without payouts gets zeros', async () => {
    const res = await analytics(await newTenant());

    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { total_volume_cents: 0, failure_rate: 0, top_recipients: [] });
  });

  test('an unknown tenant returns 404 and a malformed ID returns 400', async () => {
    const unknown = await analytics(randomUUID());
    const malformed = await analytics('not-an-id');

    assert.deepEqual([unknown.status, unknown.body.error.code], [404, 'TENANT_NOT_FOUND']);
    assert.deepEqual([malformed.status, malformed.body.error.code], [400, 'INVALID_REQUEST']);
  });
});

describe('analytics under load', () => {
  test('100 simultaneous requests read the payouts once', async () => {
    const tenantId = await newTenant();
    await addPayouts(tenantId, [{ to, cents: 100 }]);
    const counted = countPayoutQueries(pool);
    const countedApp = buildApp({ pool: counted.pool });
    try {
      const results = await Promise.all(Array.from({ length: 100 }, () => analytics(tenantId, countedApp)));

      for (const result of results) assert.deepEqual([result.status, result.body.total_volume_cents], [200, 100]);
      assert.equal(counted.count(), 1);
    } finally {
      await countedApp.close();
    }
  });

  test('serves the cached result until it expires, then shows new payouts', async () => {
    const tenantId = await newTenant();
    await addPayouts(tenantId, [{ to, cents: 100 }]);
    assert.equal((await analytics(tenantId)).body.total_volume_cents, 100);
    await addPayouts(tenantId, [{ to, cents: 50 }]);

    assert.equal((await analytics(tenantId)).body.total_volume_cents, 100);
    await sleep(Number(process.env.ANALYTICS_CACHE_MS) + 100);
    assert.equal((await analytics(tenantId)).body.total_volume_cents, 150);
  });

  test('a second API process reuses the result cached by the first', async () => {
    const tenantId = await newTenant();
    await addPayouts(tenantId, [{ to, cents: 100 }]);
    const counted = countPayoutQueries(pool);
    const secondApp = buildApp({ pool: counted.pool });
    try {
      await analytics(tenantId);
      const res = await analytics(tenantId, secondApp);

      assert.deepEqual([res.status, res.body.total_volume_cents], [200, 100]);
      assert.equal(counted.count(), 0);
    } finally {
      await secondApp.close();
    }
  });

  test('still answers from the database when Redis is down', { timeout: 5_000 }, async () => {
    const tenantId = await newTenant();
    await addPayouts(tenantId, [{ to, cents: 100 }]);
    const appWithoutRedis = buildApp({ pool, redisUrl: 'redis://127.0.0.1:1' });
    try {
      const res = await analytics(tenantId, appWithoutRedis);

      assert.deepEqual([res.status, res.body.total_volume_cents], [200, 100]);
    } finally {
      await appWithoutRedis.close();
    }
  });
});
