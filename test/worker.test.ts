import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { after, before, beforeEach, describe, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/api/app.ts';
import { processNextBatch } from '../src/worker/process-batch.ts';
import { CSV_HEADER, uploadCsv, waitUntil } from './csv-helpers.ts';
import { balanceOf, createAccount, createTenant, pool, postTransfer } from './helpers.ts';
import {
  batchOf, clearQueue, csvOf, errorsOf, escrowBalance, eventsOf, forceKill, MONDAY, payoutsOf,
  snapshot, startWorker, SUNDAY, topUp, totalBalance, TUESDAY,
} from './worker-helpers.ts';
import type { Row } from './worker-helpers.ts';

let app: FastifyInstance;
before(() => { app = buildApp({ pool }); });
beforeEach(clearQueue);
after(async () => {
  await clearQueue();
  await app.close();
  await pool.end();
  await rm('uploads/test', { recursive: true, force: true });
});

async function upload(tenantId: string, csv: string | Row[]): Promise<string> {
  const res = await uploadCsv(app, tenantId, typeof csv === 'string' ? csv : csvOf(csv));
  assert.equal(res.status, 202);
  return res.body.id;
}

/** Uploads a file and processes it to the end. */
async function run(tenantId: string, csv: string | Row[]): Promise<string> {
  const batchId = await upload(tenantId, csv);
  assert.equal(await processNextBatch(pool), true);
  assert.equal((await batchOf(batchId)).status, 'COMPLETED');
  return batchId;
}

const statuses = async (tenantId: string) =>
  Object.fromEntries((await payoutsOf(tenantId)).map((payout) => [payout.ref, payout.status]));

describe('settling a file', () => {
  test('debits the merchant the amount plus 1%, and pays the recipients and escrow', async () => {
    const { tenantId, accountId } = await createTenant({ balanceCents: 100_000 });
    const recipients = await Promise.all([0, 0, 0].map((balanceCents) => createAccount({ balanceCents })));
    const escrowBefore = await escrowBalance();
    const totalBefore = await totalBalance();

    const batchId = await run(tenantId, recipients.map((to, i) => ({ ref: `R${i + 1}`, to, cents: 10_000 })));

    assert.equal(await balanceOf(accountId), 100_000 - 3 * 10_100);
    for (const recipient of recipients) assert.equal(await balanceOf(recipient), 10_000);
    assert.equal(await escrowBalance() - escrowBefore, 300);
    assert.equal(await totalBalance(), totalBefore);
    assert.deepEqual(await statuses(tenantId), { R1: 'SETTLED', R2: 'SETTLED', R3: 'SETTLED' });
    const batch = await batchOf(batchId);
    assert.deepEqual([batch.processed_rows, batch.error_rows], [3, 0]);
    assert.ok(batch.started_at && batch.finished_at);
  });

  test('rounds the 1% fee half-up to a whole cent', async () => {
    const { tenantId } = await createTenant({ balanceCents: 100_000 });
    const to = await createAccount({ balanceCents: 0 });

    await run(tenantId, [49, 50, 149, 150].map((cents) => ({ ref: `A${String(cents).padStart(3, '0')}`, to, cents })));

    assert.deepEqual((await payoutsOf(tenantId)).map((payout) => payout.fee), [0, 1, 1, 2]);
  });

  test('processes every row of a file longer than one chunk', async () => {
    const { tenantId, accountId } = await createTenant({ balanceCents: 2_500 * 101 });
    const to = await createAccount({ balanceCents: 0 });

    const batchId = await run(tenantId, Array.from({ length: 2_500 }, (_, i) => ({ ref: `R${i}`, to, cents: 100 })));

    assert.deepEqual(await snapshot(batchId, accountId), {
      status: 'COMPLETED', processed_rows: 2_500, payouts: 2_500, settled: 2_500, events: 5_000, merchant_cents: 0,
    });
    assert.equal(await balanceOf(to), 250_000);
  });

  test('reads reordered columns, quoted values and Windows line endings', async () => {
    const { tenantId } = await createTenant({ balanceCents: 100_000 });
    const to = await createAccount({ balanceCents: 0 });

    await run(tenantId, `\uFEFFamount_cents,updated_at,external_ref,recipient_account_id\r\n700,${MONDAY},"R,1",${to}\r\n`);

    assert.deepEqual(await statuses(tenantId), { 'R,1': 'SETTLED' });
    assert.equal(await balanceOf(to), 700);
  });

  test('returns false when no batch is waiting', async () => {
    assert.equal(await processNextBatch(pool), false);
  });
});

describe('not enough money', () => {
  test('settles what the merchant can afford and fails the rest without a fee', async () => {
    const { tenantId, accountId } = await createTenant({ balanceCents: 25_000 });
    const to = await createAccount({ balanceCents: 0 });
    const escrowBefore = await escrowBalance();

    await run(tenantId, ['R1', 'R2', 'R3'].map((ref) => ({ ref, to })));

    assert.deepEqual(await statuses(tenantId), { R1: 'SETTLED', R2: 'SETTLED', R3: 'FAILED' });
    assert.match((await payoutsOf(tenantId))[2]!.failure_reason, /insufficient/i);
    assert.equal(await balanceOf(accountId), 25_000 - 2 * 10_100);
    assert.equal(await balanceOf(to), 20_000);
    assert.equal(await escrowBalance() - escrowBefore, 200);
  });

  test('fails a payout when the merchant can cover the amount but not the fee', async () => {
    const { tenantId, accountId } = await createTenant({ balanceCents: 10_099 });

    await run(tenantId, [{ ref: 'R1', to: await createAccount({ balanceCents: 0 }), cents: 10_000 }]);

    assert.deepEqual(await statuses(tenantId), { R1: 'FAILED' });
    assert.equal(await balanceOf(accountId), 10_099);
  });

  test('goes in file order: a payout that is too large fails, and later ones that fit still settle', async () => {
    const { tenantId } = await createTenant({ balanceCents: 25_000 });
    const to = await createAccount({ balanceCents: 0 });

    await run(tenantId, [{ ref: 'R1', to }, { ref: 'R2', to, cents: 90_000 }, { ref: 'R3', to }]);

    assert.deepEqual(await statuses(tenantId), { R1: 'SETTLED', R2: 'FAILED', R3: 'SETTLED' });
  });
});

describe('invalid rows', () => {
  test('reports each one with its row number and reason, and settles the valid rows', async () => {
    const { tenantId } = await createTenant({ balanceCents: 100_000 });
    const to = await createAccount({ balanceCents: 0 });
    const cases: [line: string, reason: RegExp | null][] = [
      [`GOOD-1,${to},100,${MONDAY}`, null],
      [`,${to},100,${MONDAY}`, /external_ref/],
      [`${'x'.repeat(256)},${to},100,${MONDAY}`, /external_ref/],
      [`NUL\0,${to},100,${MONDAY}`, /external_ref/],
      [`BAD,${'x'.repeat(20_000)}`, /longer/],
      [`BAD,not-an-id,100,${MONDAY}`, /recipient_account_id/],
      [`BAD,${randomUUID()},100,${MONDAY}`, /does not exist/],
      ...['0', '-5', '10.5', 'abc', '', '99999999999999999999'].map(
        (amount): [string, RegExp] => [`BAD,${to},${amount},${MONDAY}`, /amount_cents/],
      ),
      ...['yesterday', '', '2026-02-30T10:00:00Z'].map(
        (date): [string, RegExp] => [`BAD,${to},100,${date}`, /updated_at/],
      ),
      [`BAD,${to},100`, /columns/],
      [`BAD,${to},100,${MONDAY},extra`, /columns/],
      [`GOOD-2,${to},100,${MONDAY}`, null],
    ];

    const batchId = await run(tenantId, [CSV_HEADER, ...cases.map(([line]) => line)].join('\n'));

    const expected = cases.flatMap(([, reason], i) => (reason ? [{ row: i + 1, reason }] : []));
    const errors = await errorsOf(batchId);
    assert.deepEqual(errors.map((error) => error.row_number), expected.map(({ row }) => row));
    errors.forEach((error, i) => assert.match(error.error, expected[i]!.reason));
    assert.deepEqual(await statuses(tenantId), { 'GOOD-1': 'SETTLED', 'GOOD-2': 'SETTLED' });
    const batch = await batchOf(batchId);
    assert.deepEqual([batch.processed_rows, batch.error_rows], [cases.length, expected.length]);
  });
});

describe('the same external_ref again', () => {
  test('uploading the same file twice pays everyone once and reports the repeated rows', async () => {
    const { tenantId, accountId } = await createTenant({ balanceCents: 100_000 });
    const to = await createAccount({ balanceCents: 0 });
    const file = [{ ref: 'R1', to }, { ref: 'R2', to }];

    await run(tenantId, file);
    const second = await run(tenantId, file);

    assert.equal(await balanceOf(to), 20_000);
    assert.equal(await balanceOf(accountId), 100_000 - 2 * 10_100);
    assert.deepEqual((await errorsOf(second)).map((error) => error.external_ref), ['R1', 'R2']);
  });

  for (const [name, order] of [['older row first', [SUNDAY, TUESDAY]], ['newer row first', [TUESDAY, SUNDAY]]] as const) {
    test(`twice in one file pays only the newer row (${name})`, async () => {
      const { tenantId } = await createTenant({ balanceCents: 100_000 });
      const to = await createAccount({ balanceCents: 0 });

      const batchId = await run(tenantId, order.map((at) => ({ ref: 'R1', to, at, cents: at === TUESDAY ? 500 : 300 })));

      assert.equal(await balanceOf(to), 500);
      assert.equal((await payoutsOf(tenantId)).length, 1);
      assert.deepEqual((await errorsOf(batchId)).map((error) => error.row_number), [order[0] === SUNDAY ? 1 : 2]);
    });
  }

  test('twice in one file pays only the newer row, even when the rows are thousands of lines apart', async () => {
    const { tenantId } = await createTenant({ balanceCents: 10_000_000 });
    const to = await createAccount({ balanceCents: 0 });
    const filler = await createAccount({ balanceCents: 0 });

    await run(tenantId, [
      { ref: 'R1', to, at: SUNDAY, cents: 300 },
      ...Array.from({ length: 2_500 }, (_, i) => ({ ref: `F${i}`, to: filler, cents: 100 })),
      { ref: 'R1', to, at: TUESDAY, cents: 500 },
    ]);

    assert.equal(await balanceOf(to), 500);
  });

  test('an older row changes nothing, even for a failed payout', async () => {
    const { tenantId, accountId } = await createTenant({ balanceCents: 0 });
    const to = await createAccount({ balanceCents: 0 });
    await run(tenantId, [{ ref: 'R1', to, at: MONDAY }]);
    await topUp(accountId, 100_000);

    const second = await run(tenantId, [{ ref: 'R1', to, at: SUNDAY }]);

    assert.deepEqual(await statuses(tenantId), { R1: 'FAILED' });
    assert.equal(await balanceOf(to), 0);
    assert.equal((await errorsOf(second)).length, 1);
  });

  test('a newer row retries a failed payout with its new details', async () => {
    const { tenantId, accountId } = await createTenant({ balanceCents: 0 });
    const to = await createAccount({ balanceCents: 0 });
    await run(tenantId, [{ ref: 'R1', to, at: MONDAY, cents: 10_000 }]);
    const [failed] = await payoutsOf(tenantId);
    await topUp(accountId, 100_000);

    const second = await run(tenantId, [{ ref: 'R1', to, at: TUESDAY, cents: 20_000 }]);

    const [retried, ...others] = await payoutsOf(tenantId);
    assert.deepEqual(others, []);
    assert.equal(retried.id, failed.id);
    assert.deepEqual(
      [retried.status, retried.cents, retried.fee, retried.failure_reason, retried.batch_id],
      ['SETTLED', 20_000, 200, null, second],
    );
    assert.equal(await balanceOf(to), 20_000);
  });

  test('a newer row cannot change a settled payout', async () => {
    const { tenantId, accountId } = await createTenant({ balanceCents: 100_000 });
    const to = await createAccount({ balanceCents: 0 });
    await run(tenantId, [{ ref: 'R1', to, at: MONDAY, cents: 10_000 }]);

    const second = await run(tenantId, [{ ref: 'R1', to, at: TUESDAY, cents: 20_000 }]);

    assert.equal((await payoutsOf(tenantId))[0]!.cents, 10_000);
    assert.equal(await balanceOf(to), 10_000);
    assert.equal(await balanceOf(accountId), 100_000 - 10_100);
    assert.match((await errorsOf(second))[0]!.error, /already.*(settled|paid)/i);
  });

  test('two merchants can use the same reference', async () => {
    const first = await createTenant({ balanceCents: 100_000 });
    const second = await createTenant({ balanceCents: 100_000 });
    const to = await createAccount({ balanceCents: 0 });

    await run(first.tenantId, [{ ref: 'R1', to }]);
    await run(second.tenantId, [{ ref: 'R1', to }]);

    assert.equal(await balanceOf(to), 20_000);
  });
});

describe('crashes and concurrency', () => {
  test('a worker killed three times mid-file still pays everyone exactly once', { timeout: 60_000 }, async () => {
    const rowCount = 20_000;
    const startCents = rowCount * 101 + 5_000;
    const { tenantId, accountId } = await createTenant({ balanceCents: startCents });
    const recipients = await Promise.all(Array.from({ length: 10 }, () => createAccount({ balanceCents: 0 })));
    const totalBefore = await totalBalance();
    const batchId = await upload(
      tenantId,
      Array.from({ length: rowCount }, (_, i) => ({ ref: `R${i}`, to: recipients[i % 10]!, cents: 100 })),
    );

    let processed = 0;
    for (let kill = 1; kill <= 3; kill++) {
      const worker = startWorker();
      try {
        await waitUntil('the worker makes progress', async () => (await batchOf(batchId)).processed_rows > processed, 10_000);
      } finally {
        await forceKill(worker);
      }

      const state = await snapshot(batchId, accountId);
      assert.equal(state.status, 'PROCESSING', `kill ${kill} must land mid-file`);
      processed = state.processed_rows;
      assert.deepEqual(
        { payouts: state.payouts, settled: state.settled, events: state.events, merchant_cents: state.merchant_cents },
        { payouts: processed, settled: processed, events: processed * 2, merchant_cents: startCents - processed * 101 },
      );
    }

    const worker = startWorker();
    try {
      await waitUntil('the batch completes', async () => (await batchOf(batchId)).status === 'COMPLETED', 30_000);
    } finally {
      await forceKill(worker);
    }

    assert.deepEqual(await snapshot(batchId, accountId), {
      status: 'COMPLETED', processed_rows: rowCount, payouts: rowCount, settled: rowCount, events: rowCount * 2, merchant_cents: 5_000,
    });
    for (const recipient of recipients) assert.equal(await balanceOf(recipient), (rowCount / 10) * 100);
    assert.equal(await totalBalance(), totalBefore);
  });

  test('two workers share the waiting batches without processing any twice', async () => {
    const to = await createAccount({ balanceCents: 0 });
    const tenants = await Promise.all(Array.from({ length: 4 }, () => createTenant({ balanceCents: 100_000 })));
    for (const { tenantId } of tenants) await upload(tenantId, [{ ref: 'R1', to }, { ref: 'R2', to }]);

    const drain = async () => {
      let count = 0;
      while (await processNextBatch(pool)) count++;
      return count;
    };
    const [first, second] = await Promise.all([drain(), drain()]);

    assert.equal(first + second, 4);
    assert.equal(await balanceOf(to), 4 * 20_000);
    for (const { accountId } of tenants) assert.equal(await balanceOf(accountId), 100_000 - 2 * 10_100);
  });

  test('two workers resuming the same interrupted batch pay everyone once', async () => {
    const { tenantId, accountId } = await createTenant({ balanceCents: 3_000 * 101 });
    const to = await createAccount({ balanceCents: 0 });
    const batchId = await upload(tenantId, Array.from({ length: 3_000 }, (_, i) => ({ ref: `R${i}`, to, cents: 100 })));
    await pool.query("UPDATE payout_batches SET status = 'PROCESSING', started_at = now() WHERE id = $1", [batchId]);

    await Promise.all([
      processNextBatch(pool, { resumeInterrupted: true }),
      processNextBatch(pool, { resumeInterrupted: true }),
    ]);

    assert.deepEqual(await snapshot(batchId, accountId), {
      status: 'COMPLETED', processed_rows: 3_000, payouts: 3_000, settled: 3_000, events: 6_000, merchant_cents: 0,
    });
    assert.equal(await balanceOf(to), 300_000);
    // Errors here would mean the second worker processed rows the first had already done.
    assert.equal((await batchOf(batchId)).error_rows, 0);
  });

  test('transfers between the people being paid never deadlock with the batch', { timeout: 30_000 }, async () => {
    const { tenantId, accountId } = await createTenant({ balanceCents: 1_000_000 });
    const recipients = await Promise.all(Array.from({ length: 100 }, () => createAccount({ balanceCents: 10_000 })));
    const totalBefore = await totalBalance();
    const batchId = await upload(
      tenantId,
      Array.from({ length: 5_000 }, (_, i) => ({ ref: `R${i}`, to: recipients[(i * 37) % 100]!, cents: 100 })),
    );

    let running = true;
    const failures: unknown[] = [];
    const transferUntilDone = async (seed: number) => {
      for (let i = seed; running; i += 7) {
        const from = recipients[i % 100]!;
        const to = recipients[(i * 3 + 1) % 100]!;
        if (from === to) continue;
        const res = await postTransfer(app, { from_account_id: from, to_account_id: to, amount_cents: 1 });
        if (res.status !== 201) failures.push(res);
      }
    };
    const transfers = Array.from({ length: 6 }, (_, seed) => transferUntilDone(seed));
    try {
      await processNextBatch(pool);
    } finally {
      running = false;
      await Promise.all(transfers);
    }

    assert.deepEqual(failures, []);
    const state = await snapshot(batchId, accountId);
    assert.deepEqual([state.status, state.settled, state.merchant_cents], ['COMPLETED', 5_000, 1_000_000 - 5_000 * 101]);
    assert.equal(await totalBalance(), totalBefore);
  });

  test('money spent by a transfer in progress is not spent again by the batch', { timeout: 10_000 }, async () => {
    const { tenantId, accountId } = await createTenant({ balanceCents: 20_200 });
    const to = await createAccount({ balanceCents: 0 });
    await upload(tenantId, [{ ref: 'R1', to }, { ref: 'R2', to }]);

    // Hold a transfer open after it has taken the money but before it commits.
    const transfer = await pool.connect();
    try {
      await transfer.query('BEGIN');
      await transfer.query('UPDATE accounts SET balance_cents = balance_cents - 10100 WHERE id = $1', [accountId]);
      const processing = processNextBatch(pool);
      await waitUntil('the worker waits for the wallet', async () => {
        const { rows } = await pool.query(
          "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
        );
        return rows.length > 0;
      });
      await transfer.query('COMMIT');
      await processing;
    } finally {
      transfer.release();
    }

    assert.deepEqual(await statuses(tenantId), { R1: 'SETTLED', R2: 'FAILED' });
    assert.equal(await balanceOf(accountId), 0);
  });

  test('a batch whose file is missing is marked FAILED, and the next batch still runs', async () => {
    const { tenantId } = await createTenant({ balanceCents: 100_000 });
    const to = await createAccount({ balanceCents: 0 });
    const lost = await upload(tenantId, [{ ref: 'R1', to }]);
    await rm(`${process.env.UPLOAD_DIR}/${lost}.csv`);

    assert.equal(await processNextBatch(pool), true);
    await run(tenantId, [{ ref: 'R2', to }]);

    assert.equal((await batchOf(lost)).status, 'FAILED');
    assert.deepEqual(await statuses(tenantId), { R2: 'SETTLED' });
  });
});

describe('webhook events', () => {
  test('each payout saves CREATED, then SETTLED or FAILED', async () => {
    const { tenantId } = await createTenant({ balanceCents: 10_100 });
    const to = await createAccount({ balanceCents: 0 });

    await run(tenantId, [{ ref: 'R1', to }, { ref: 'R2', to }]);

    assert.deepEqual(await eventsOf(tenantId, 'R1'), ['1 CREATED', '2 SETTLED']);
    assert.deepEqual(await eventsOf(tenantId, 'R2'), ['1 CREATED', '2 FAILED']);
  });

  test('a retried payout continues its version numbers', async () => {
    const { tenantId, accountId } = await createTenant({ balanceCents: 0 });
    const to = await createAccount({ balanceCents: 0 });
    await run(tenantId, [{ ref: 'R1', to, at: MONDAY }]);
    await topUp(accountId, 100_000);

    await run(tenantId, [{ ref: 'R1', to, at: TUESDAY }]);

    assert.deepEqual(await eventsOf(tenantId, 'R1'), ['1 CREATED', '2 FAILED', '3 CREATED', '4 SETTLED']);
  });
});
