import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/api/app.ts';
import { processNextBatch } from '../src/worker/process-batch.ts';
import { startWebhookSender } from '../src/worker/webhook-sender.ts';
import type { SenderOptions } from '../src/worker/webhook-sender.ts';
import { uploadCsv, waitUntil } from './csv-helpers.ts';
import { createAccount, createTenant, pool } from './helpers.ts';
import { addPayouts } from './read-helpers.ts';
import {
  addEvents, countEvents, disconnectAllTenants, eventOf, registerWebhook, startReceiver, tenantWithEvents,
} from './webhook-helpers.ts';
import { clearQueue, csvOf, forceKill, startWorker } from './worker-helpers.ts';

// The real waits are 1s, 5s, 25s and 2 minutes.
const FAST: SenderOptions = { timeoutMs: 200, retryDelaysMs: [50, 100, 200, 400], pollIntervalMs: 10 };

let app: FastifyInstance;
const cleanups: (() => Promise<unknown>)[] = [];
before(() => { app = buildApp({ pool }); });
beforeEach(disconnectAllTenants);
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
after(async () => {
  await disconnectAllTenants();
  await app.close();
  await pool.end();
  await rm('uploads/test', { recursive: true, force: true });
});

async function receiver(...args: Parameters<typeof startReceiver>) {
  const started = await startReceiver(...args);
  cleanups.push(started.close);
  return started;
}

function sender(options: SenderOptions = FAST): void {
  const started = startWebhookSender(pool, options);
  cleanups.push(started.stop);
}

async function connect(tenantId: string, url: string): Promise<string> {
  const res = await registerWebhook(app, tenantId, url);
  assert.equal(res.status, 200);
  return res.body.secret;
}

const waitForStatus = (id: string, status: string) =>
  waitUntil(`the event is ${status}`, async () => (await eventOf(id)).status === status, 5_000);

describe('sending webhooks', () => {
  test('sends the event with a signature the merchant can check', async () => {
    const merchant = await receiver();
    const { tenantId, eventIds: [id] } = await tenantWithEvents(1);
    const secret = await connect(tenantId, merchant.url);
    sender();

    await waitForStatus(id!, 'DELIVERED');

    const [message, ...others] = merchant.received;
    assert.deepEqual(others, []);
    const event = await eventOf(id!);
    const { external_ref, occurred_at, ...rest } = message!.body;
    assert.deepEqual(rest, { event_id: id, payout_id: event.payout_id, status: 'SETTLED', version: 2 });
    assert.ok(external_ref);
    assert.equal(occurred_at, event.created_at.toISOString());
    assert.equal(message!.headers['content-type'], 'application/json');
    const timestamp = message!.headers['x-pulsepay-timestamp'];
    assert.ok(Math.abs(Date.now() / 1000 - Number(timestamp)) < 60);
    assert.equal(
      message!.headers['x-pulsepay-signature'],
      `sha256=${createHmac('sha256', secret).update(`${timestamp}.${message!.raw}`).digest('hex')}`,
    );
  });

  test('records the attempt, the latency and the delivery time', async () => {
    const merchant = await receiver(() => ({ delayMs: 60 }));
    const { tenantId, eventIds: [id] } = await tenantWithEvents(1);
    await connect(tenantId, merchant.url);
    sender();

    await waitForStatus(id!, 'DELIVERED');

    const event = await eventOf(id!);
    assert.equal(event.attempts, 1);
    assert.ok(event.latency_ms >= 55 && event.latency_ms < 200, `latency was ${event.latency_ms}ms`);
    assert.ok(event.delivered_at >= event.created_at);
    assert.equal(event.last_error, null);
  });

  test('sends CREATED and SETTLED for a payout processed from a CSV', async () => {
    await clearQueue();
    const merchant = await receiver();
    const { tenantId } = await createTenant({ balanceCents: 100_000 });
    await connect(tenantId, merchant.url);
    const to = await createAccount({ balanceCents: 0 });
    assert.equal((await uploadCsv(app, tenantId, csvOf([{ ref: 'R1', to }]))).status, 202);
    await processNextBatch(pool);
    sender();

    await waitUntil('both events arrive', async () => merchant.received.length === 2);

    const messages = merchant.received.map(({ body }) => [body.external_ref, body.version, body.status]);
    assert.deepEqual(messages.sort(), [['R1', 1, 'CREATED'], ['R1', 2, 'SETTLED']]);
  });

  test('holds events until the merchant registers a URL', async () => {
    const merchant = await receiver();
    const { tenantId, eventIds: [id] } = await tenantWithEvents(1);
    sender();
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual([(await eventOf(id!)).status, (await eventOf(id!)).attempts], ['PENDING', 0]);

    await connect(tenantId, merchant.url);

    await waitForStatus(id!, 'DELIVERED');
  });
});

describe('retrying webhooks', () => {
  test('retries a failure with longer waits each time until it succeeds', async () => {
    const merchant = await receiver((_request, count) => ({ status: count <= 3 ? 500 : 200 }));
    const { tenantId, eventIds: [id] } = await tenantWithEvents(1);
    await connect(tenantId, merchant.url);
    sender();

    await waitForStatus(id!, 'DELIVERED');

    assert.equal((await eventOf(id!)).attempts, 4);
    const waits = merchant.received.slice(1).map(({ at }, i) => at - merchant.received[i]!.at);
    [50, 100, 200].forEach((delay, i) => assert.ok(waits[i]! >= delay, `wait ${i + 1} was ${waits[i]}ms`));
    assert.equal(new Set(merchant.received.map(({ body }) => body.event_id)).size, 1);
  });

  const failures: [name: string, answer: Parameters<typeof startReceiver>[0], error: RegExp][] = [
    ['a 500 error', () => ({ status: 500 }), /500/],
    ['a 404 error', () => ({ status: 404 }), /404/],
    ['a redirect, which is not followed', () => ({ status: 302, headers: { location: '/elsewhere' } }), /302/],
    ['no answer in time', () => ({ delayMs: 5_000 }), /timed out/i],
  ];
  for (const [name, answer, error] of failures) {
    test(`treats ${name} as a failure and records the reason`, async () => {
      const merchant = await receiver(answer);
      const { tenantId, eventIds: [id] } = await tenantWithEvents(1);
      await connect(tenantId, merchant.url);
      sender({ ...FAST, retryDelaysMs: [60_000] });

      await waitUntil('the attempt is recorded', async () => (await eventOf(id!)).last_error !== null);

      const event = await eventOf(id!);
      assert.deepEqual([event.status, event.attempts], ['PENDING', 1]);
      assert.match(event.last_error, error);
      assert.ok(event.next_attempt_at.getTime() > Date.now() + 50_000);
      assert.deepEqual(merchant.received.map(({ path }) => path), ['/hook']);
    });
  }

  test('treats a server that cannot be reached as a failure', async () => {
    const merchant = await startReceiver();
    await merchant.close();
    const { tenantId, eventIds: [id] } = await tenantWithEvents(1);
    await connect(tenantId, merchant.url);
    sender({ ...FAST, retryDelaysMs: [60_000] });

    await waitUntil('the attempt is recorded', async () => (await eventOf(id!)).last_error !== null);

    assert.deepEqual([(await eventOf(id!)).status, (await eventOf(id!)).attempts], ['PENDING', 1]);
  });

  test('gives up after 5 attempts, and a replay sends the event again', async () => {
    let healthy = false;
    const merchant = await receiver(() => ({ status: healthy ? 200 : 500 }));
    const { tenantId, eventIds: [id] } = await tenantWithEvents(1);
    await connect(tenantId, merchant.url);
    sender();

    await waitForStatus(id!, 'DEAD');
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(merchant.received.length, 5);
    assert.equal((await eventOf(id!)).attempts, 5);
    assert.match((await eventOf(id!)).last_error, /500/);

    healthy = true;
    const res = await app.inject({
      method: 'POST', url: `/webhook-events/${id}/replay`, headers: { 'idempotency-key': `replay-${id}` },
    });
    assert.equal(res.statusCode, 202);
    await waitForStatus(id!, 'DELIVERED');
    assert.equal(merchant.received.at(-1)!.body.event_id, id);
  });

  test('a late retry still announces the old status with its old version', async () => {
    // The first message fails once, so it arrives after the newer one.
    const merchant = await receiver(({ body }, count) => ({ status: body.version === 1 && count <= 2 ? 500 : 200 }));
    const { tenantId } = await createTenant({ balanceCents: 0 });
    const [payoutId] = await addPayouts(tenantId, [{ to: await createAccount({ balanceCents: 0 }) }]);
    const [created] = await addEvents(tenantId, [payoutId!], 'CREATED', 1);
    const [settled] = await addEvents(tenantId, [payoutId!], 'SETTLED', 2);
    await connect(tenantId, merchant.url);
    sender();

    await Promise.all([waitForStatus(created!, 'DELIVERED'), waitForStatus(settled!, 'DELIVERED')]);

    const last = merchant.received.at(-1)!.body;
    assert.deepEqual([last.version, last.status], [1, 'CREATED']);
    // A merchant that keeps only the highest version ends up with the right status.
    const newest = merchant.received.map(({ body }) => body).toSorted((a, b) => b.version - a.version)[0];
    assert.equal(newest.status, 'SETTLED');
    const { rows } = await pool.query('SELECT status FROM payouts WHERE id = $1', [payoutId]);
    assert.equal(rows[0].status, 'SETTLED');
  });
});

describe('isolation, crashes and concurrency', () => {
  test('a merchant that takes 10 seconds to answer does not delay a healthy one', { timeout: 20_000 }, async () => {
    const slow = await receiver(() => ({ delayMs: 10_000 }));
    const healthy = await receiver();
    // The slow merchant's events are older, so they come first in line.
    const first = await tenantWithEvents(300);
    const second = await tenantWithEvents(300);
    await connect(first.tenantId, slow.url);
    await connect(second.tenantId, healthy.url);
    const startedAt = Date.now();
    sender({ ...FAST, timeoutMs: 3_000 });

    await waitUntil('the healthy merchant has everything', async () => (await countEvents(second.tenantId, 'DELIVERED')) === 300, 2_500);

    assert.ok(Date.now() - startedAt < 2_500);
    assert.equal(await countEvents(first.tenantId, 'DELIVERED'), 0);
    assert.ok(slow.maxOpen() > 0 && slow.maxOpen() <= 10, `${slow.maxOpen()} requests were open at once`);
  });

  test('two senders never send the same event twice', async () => {
    const merchant = await receiver(() => ({ delayMs: 5 }));
    const { tenantId, eventIds } = await tenantWithEvents(200);
    await connect(tenantId, merchant.url);
    sender();
    sender();

    await waitUntil('everything is delivered', async () => (await countEvents(tenantId, 'DELIVERED')) === 200, 10_000);

    assert.deepEqual(merchant.received.map(({ body }) => body.event_id).toSorted(), eventIds.toSorted());
  });

  test('an event being sent when the worker is killed is sent again', { timeout: 20_000 }, async () => {
    await clearQueue();
    let answering = false;
    const merchant = await receiver(() => ({ delayMs: answering ? 0 : 60_000 }));
    const { tenantId, eventIds: [id] } = await tenantWithEvents(1);
    await connect(tenantId, merchant.url);
    const worker = startWorker();
    try {
      await waitUntil('the worker sends the event', async () => merchant.received.length === 1, 10_000);
    } finally {
      await forceKill(worker);
    }

    const interrupted = await eventOf(id!);
    assert.equal(interrupted.status, 'PENDING');
    const reservedFor = interrupted.next_attempt_at.getTime() - Date.now();
    assert.ok(reservedFor > 0 && reservedFor <= 30_000, `reserved for ${reservedFor}ms`);

    // Skip the rest of that wait.
    await pool.query('UPDATE webhook_events SET next_attempt_at = now() WHERE id = $1', [id]);
    answering = true;
    sender();
    await waitForStatus(id!, 'DELIVERED');
    assert.deepEqual(merchant.received.map(({ body }) => body.event_id), [id, id]);
  });
});
