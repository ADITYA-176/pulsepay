import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { after, before, describe, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/api/app.ts';
import { startWebhookSender } from '../src/worker/webhook-sender.ts';
import { waitUntil } from './csv-helpers.ts';
import { createTenant, pool } from './helpers.ts';
import { get } from './read-helpers.ts';
import { disconnectAllTenants, eventOf, registerWebhook, tenantWithEvents } from './webhook-helpers.ts';

const DELAY_MS = 400; // The real delay is 10 seconds.

let app: FastifyInstance;
let baseUrl: string;
before(async () => {
  await disconnectAllTenants();
  app = buildApp({ pool, mockDelayMs: DELAY_MS });
  await app.listen({ port: 0, host: '127.0.0.1' }); // The sender needs a real address to call.
  baseUrl = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
});
after(async () => {
  await disconnectAllTenants();
  app.server.closeAllConnections();
  await app.close();
  await pool.end();
});

const newTenant = async () => (await createTenant({ balanceCents: 0 })).tenantId;

async function setMode(tenantId: string, mode: unknown) {
  const response = await app.inject({ method: 'PUT', url: `/mock-webhook/${tenantId}/mode`, payload: { mode } });
  return { status: response.statusCode, body: response.json() };
}

async function callMock(tenantId: string) {
  const startedAt = performance.now();
  const response = await app.inject({ method: 'POST', url: `/mock-webhook/${tenantId}`, payload: { event_id: randomUUID() } });
  return { status: response.statusCode, ms: performance.now() - startedAt };
}

describe('the mock webhook receiver', () => {
  test('answers 200 until told otherwise', async () => {
    const tenantId = await newTenant();

    assert.equal((await callMock(tenantId)).status, 200);
    assert.deepEqual(await get(app, `/mock-webhook/${tenantId}/mode`), { status: 200, body: { mode: '200' } });
  });

  test('answers 500 in 500 mode, and 200 again after switching back', async () => {
    const tenantId = await newTenant();

    assert.deepEqual(await setMode(tenantId, '500'), { status: 200, body: { mode: '500' } });
    assert.equal((await callMock(tenantId)).status, 500);
    assert.deepEqual((await get(app, `/mock-webhook/${tenantId}/mode`)).body, { mode: '500' });

    await setMode(tenantId, '200');
    assert.equal((await callMock(tenantId)).status, 200);
  });

  test('answers 200 after the delay in delay mode', async () => {
    const tenantId = await newTenant();
    await setMode(tenantId, 'delay');

    const answer = await callMock(tenantId);

    assert.equal(answer.status, 200);
    assert.ok(answer.ms >= DELAY_MS - 5, `answered after ${answer.ms}ms`);
  });

  test("changing one tenant's mode does not affect another's", async () => {
    const [first, second] = [await newTenant(), await newTenant()];
    await setMode(first, '500');

    assert.equal((await callMock(first)).status, 500);
    assert.equal((await callMock(second)).status, 200);
  });

  for (const mode of ['404', 'slow', '', 200, null]) {
    test(`the mode ${JSON.stringify(mode)} returns 400 and changes nothing`, async () => {
      const tenantId = await newTenant();
      await setMode(tenantId, '500');

      const res = await setMode(tenantId, mode);

      assert.deepEqual([res.status, res.body.error.code], [400, 'INVALID_REQUEST']);
      assert.equal((await callMock(tenantId)).status, 500);
    });
  }

  test('an unknown tenant returns 404 and a malformed ID returns 400', async () => {
    const unknown = await setMode(randomUUID(), '500');
    const unknownRead = await get(app, `/mock-webhook/${randomUUID()}/mode`);
    const malformed = await setMode('not-an-id', '500');

    assert.deepEqual([unknown.status, unknown.body.error.code], [404, 'TENANT_NOT_FOUND']);
    assert.deepEqual([unknownRead.status, unknownRead.body.error.code], [404, 'TENANT_NOT_FOUND']);
    assert.deepEqual([malformed.status, malformed.body.error.code], [400, 'INVALID_REQUEST']);
  });
});

describe('sending real webhooks to the mock', () => {
  async function connectedTenant(mode: string): Promise<string> {
    const { tenantId, eventIds } = await tenantWithEvents(1);
    assert.equal((await setMode(tenantId, mode)).status, 200);
    await registerWebhook(app, tenantId, `${baseUrl}/mock-webhook/${tenantId}`);
    return eventIds[0]!;
  }

  test('events fail in 500 mode and are delivered after switching to 200', async () => {
    const eventId = await connectedTenant('500');
    const { tenant_id: tenantId } = await eventOf(eventId);
    const sender = startWebhookSender(pool, { retryDelaysMs: Array(20).fill(50), pollIntervalMs: 10 });
    try {
      await waitUntil('it has failed twice', async () => (await eventOf(eventId)).attempts >= 2);
      assert.match((await eventOf(eventId)).last_error, /500/);

      await setMode(tenantId, '200');

      await waitUntil('it is delivered', async () => (await eventOf(eventId)).status === 'DELIVERED');
    } finally {
      await sender.stop();
    }
  });

  test('events time out in delay mode when the sender gives up first', async () => {
    const eventId = await connectedTenant('delay');
    const sender = startWebhookSender(pool, { timeoutMs: DELAY_MS / 4, retryDelaysMs: [60_000], pollIntervalMs: 10 });
    try {
      await waitUntil('the attempt is recorded', async () => (await eventOf(eventId)).last_error !== null);
      assert.match((await eventOf(eventId)).last_error, /timed out/i);
    } finally {
      await sender.stop();
    }
  });
});
