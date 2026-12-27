import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/api/app.ts';
import { createTenant, pool } from './helpers.ts';
import { get } from './read-helpers.ts';
import { disconnectAllTenants, eventOf, registerWebhook, tenantWithEvents } from './webhook-helpers.ts';

let app: FastifyInstance;
before(() => { app = buildApp({ pool }); });
after(async () => { await disconnectAllTenants(); await app.close(); await pool.end(); });

async function replay(id: string, key: string | null = randomUUID()) {
  const response = await app.inject({
    method: 'POST',
    url: `/webhook-events/${id}/replay`,
    headers: key === null ? {} : { 'idempotency-key': key },
  });
  return { status: response.statusCode, body: response.json() };
}

const setStatus = (id: string, status: string) =>
  pool.query("UPDATE webhook_events SET status = $2, attempts = 5, last_error = 'HTTP 500' WHERE id = $1", [id, status]);

describe('PUT /tenants/:id/webhook', () => {
  test('saves the URL and returns a signing secret', async () => {
    const { tenantId } = await createTenant({ balanceCents: 0 });

    const res = await registerWebhook(app, tenantId, 'https://merchant.example/hook');

    assert.equal(res.status, 200);
    assert.equal(res.body.url, 'https://merchant.example/hook');
    assert.ok(res.body.secret.length >= 32);
  });

  test('changing the URL keeps the secret, so a retry is harmless', async () => {
    const { tenantId } = await createTenant({ balanceCents: 0 });

    const first = await registerWebhook(app, tenantId, 'https://merchant.example/old');
    const second = await registerWebhook(app, tenantId, 'https://merchant.example/new');

    assert.equal(second.status, 200);
    assert.equal(second.body.url, 'https://merchant.example/new');
    assert.equal(second.body.secret, first.body.secret);
  });

  test('gives each tenant its own secret', async () => {
    const tenants = await Promise.all([createTenant({ balanceCents: 0 }), createTenant({ balanceCents: 0 })]);
    const [first, second] = await Promise.all(tenants.map(({ tenantId }) => registerWebhook(app, tenantId, 'https://merchant.example')));

    assert.deepEqual([first!.status, second!.status], [200, 200]);
    assert.notEqual(first!.body.secret, second!.body.secret);
  });

  for (const url of ['not a url', 'ftp://merchant.example', 'javascript:alert(1)', '', 42, null]) {
    test(`the URL ${JSON.stringify(url)} returns 400`, async () => {
      const { tenantId } = await createTenant({ balanceCents: 0 });

      const res = await registerWebhook(app, tenantId, url);

      assert.equal(res.status, 400);
      assert.equal(res.body.error.code, 'INVALID_REQUEST');
    });
  }

  test('an unknown tenant returns 404', async () => {
    const res = await registerWebhook(app, randomUUID(), 'https://merchant.example');

    assert.deepEqual([res.status, res.body.error.code], [404, 'TENANT_NOT_FOUND']);
  });
});

describe('GET /tenants/:id/webhook-events', () => {
  test("lists a tenant's events with their delivery details, and filters by status", async () => {
    const { tenantId, eventIds } = await tenantWithEvents(3);
    await tenantWithEvents(1); // belongs to someone else
    await setStatus(eventIds[0]!, 'DEAD');

    const all = await get(app, `/tenants/${tenantId}/webhook-events`);
    const dead = await get(app, `/tenants/${tenantId}/webhook-events?status=DEAD`);

    assert.equal(all.status, 200);
    assert.deepEqual(all.body.events.map((event: { id: string }) => event.id).toSorted(), eventIds.toSorted());
    assert.equal(dead.body.events.length, 1);
    const { external_ref, payout_id, created_at, next_attempt_at, ...event } = dead.body.events[0];
    assert.ok(external_ref && payout_id && created_at && next_attempt_at);
    assert.deepEqual(event, {
      id: eventIds[0], payout_status: 'SETTLED', version: 2, status: 'DEAD', attempts: 5,
      last_error: 'HTTP 500', latency_ms: null, delivered_at: null,
    });
  });

  test('returns the 50 newest events', async () => {
    const { tenantId } = await tenantWithEvents(60);

    assert.equal((await get(app, `/tenants/${tenantId}/webhook-events`)).body.events?.length, 50);
  });

  test('an unknown status returns 400 and an unknown tenant returns 404', async () => {
    const { tenantId } = await createTenant({ balanceCents: 0 });
    const badStatus = await get(app, `/tenants/${tenantId}/webhook-events?status=LOST`);
    const unknown = await get(app, `/tenants/${randomUUID()}/webhook-events`);

    assert.deepEqual([badStatus.status, badStatus.body.error.code], [400, 'INVALID_REQUEST']);
    assert.deepEqual([unknown.status, unknown.body.error.code], [404, 'TENANT_NOT_FOUND']);
  });
});

describe('POST /webhook-events/:id/replay', () => {
  test('puts a dead event back in line with a fresh set of attempts', async () => {
    const { eventIds: [id] } = await tenantWithEvents(1);
    await setStatus(id!, 'DEAD');

    const res = await replay(id!);

    assert.equal(res.status, 202);
    assert.deepEqual(res.body, { id, status: 'PENDING' });
    const event = await eventOf(id!);
    assert.deepEqual([event.status, event.attempts], ['PENDING', 0]);
    assert.ok(event.next_attempt_at.getTime() <= Date.now() + 1_000);
  });

  test('retrying the replay with the same key returns the original response', async () => {
    const { eventIds: [id] } = await tenantWithEvents(1);
    await setStatus(id!, 'DEAD');
    const key = randomUUID();

    const first = await replay(id!, key);
    const retry = await replay(id!, key);

    assert.equal(first.status, 202);
    assert.deepEqual(retry, first);
  });

  for (const status of ['PENDING', 'DELIVERED']) {
    test(`an event that is ${status} returns 409 and is not changed`, async () => {
      const { eventIds: [id] } = await tenantWithEvents(1);
      await setStatus(id!, status);

      const res = await replay(id!);

      assert.deepEqual([res.status, res.body.error.code], [409, 'EVENT_NOT_DEAD']);
      assert.deepEqual([(await eventOf(id!)).status, (await eventOf(id!)).attempts], [status, 5]);
    });
  }

  test('an unknown event returns 404, a malformed ID 400, and a missing key 400', async () => {
    const unknown = await replay(randomUUID());
    const malformed = await replay('not-an-id');
    const withoutKey = await replay(randomUUID(), null);

    assert.deepEqual([unknown.status, unknown.body.error.code], [404, 'EVENT_NOT_FOUND']);
    assert.deepEqual([malformed.status, malformed.body.error.code], [400, 'INVALID_REQUEST']);
    assert.deepEqual([withoutKey.status, withoutKey.body.error.code], [400, 'IDEMPOTENCY_KEY_REQUIRED']);
  });
});
