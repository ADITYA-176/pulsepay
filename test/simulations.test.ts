import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { after, before, describe, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/api/app.ts';
import { balanceOf, createTenant, pool } from './helpers.ts';
import { disconnectAllTenants, registerWebhook } from './webhook-helpers.ts';
import { clearQueue, forceKill, startWorker } from './worker-helpers.ts';

let app: FastifyInstance;
before(async () => {
  await disconnectAllTenants();
  await clearQueue();
  app = buildApp({ pool });
  await app.listen({ port: 0, host: '127.0.0.1' });
});
after(async () => {
  await disconnectAllTenants();
  app.server.closeAllConnections();
  await app.close();
  await pool.end();
  await rm('uploads/test', { recursive: true, force: true });
});

async function simulate(type: string, payload: object) {
  const response = await app.inject({ method: 'POST', url: `/simulations/${type}`, payload });
  return { status: response.statusCode, body: response.json() };
}

describe('stress simulations', () => {
  test('50 opposing transfers all succeed and leave the money unchanged', async () => {
    const [a, b] = [await createTenant({ balanceCents: 10_000 }), await createTenant({ balanceCents: 10_000 })];

    const { status, body } = await simulate('transfers', { tenant_a: a.tenantId, tenant_b: b.tenantId });

    assert.equal(status, 200);
    assert.deepEqual([body.requests, body.succeeded], [50, 50]);
    assert.equal(body.total_after_cents, body.total_before_cents);
    assert.deepEqual([await balanceOf(a.accountId), await balanceOf(b.accountId)], [10_000, 10_000]);
  });

  test('100 analytics refreshes cost one database query', async () => {
    const { tenantId } = await createTenant({ balanceCents: 0 });

    const { status, body } = await simulate('analytics', { tenant_id: tenantId });

    assert.equal(status, 200);
    assert.deepEqual([body.requests, body.succeeded, body.database_queries], [100, 100, 1]);
  });

  test('a webhook burst reaches the healthy merchant while the slow one is still waiting', { timeout: 30_000 }, async () => {
    const [slow, healthy] = [await createTenant({ balanceCents: 100_000 }), await createTenant({ balanceCents: 100_000 })];
    const baseUrl = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    for (const { tenantId } of [slow, healthy]) await registerWebhook(app, tenantId, `${baseUrl}/mock-webhook/${tenantId}`);
    const worker = startWorker();
    try {
      const { status, body } = await simulate('webhooks', { slow_tenant: slow.tenantId, healthy_tenant: healthy.tenantId });

      assert.equal(status, 200);
      assert.deepEqual([body.events_per_merchant, body.healthy_delivered, body.slow_delivered], [100, 100, 0]);
      assert.ok(body.duration_ms < 8_000, `took ${body.duration_ms}ms`);
    } finally {
      await forceKill(worker);
    }
  });

  test('unknown tenants return 404 and bad input returns 400', async () => {
    const id = randomUUID();
    assert.equal((await simulate('transfers', { tenant_a: id, tenant_b: id })).status, 404);
    assert.equal((await simulate('analytics', { tenant_id: id })).status, 404);
    assert.equal((await simulate('webhooks', { slow_tenant: id, healthy_tenant: id })).status, 404);
    assert.equal((await simulate('analytics', {})).status, 400);
  });
});

test('GET /metrics reports requests in Prometheus format', async () => {
  await app.inject({ method: 'GET', url: '/health' });

  const res = await app.inject({ method: 'GET', url: '/metrics' });

  assert.equal(res.statusCode, 200);
  assert.match(res.body, /http_request_duration_seconds_count\{method="GET",route="\/health",status="200"\} \d+/);
});
