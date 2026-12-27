// Sends real traffic to a running app and checks the results. Usage: npm run load
import { randomUUID } from 'node:crypto';
import { DEMO_TENANTS } from './demo-accounts.ts';

const api = process.env.API_URL ?? 'http://localhost:3000';
const [a, b] = DEMO_TENANTS.map((tenant) => tenant.id) as [string, string];
const [healthy, slow] = DEMO_TENANTS.slice(-2).map((tenant) => tenant.id) as [string, string];
let failed = false;

async function call(path: string, body?: object) {
  const startedAt = performance.now();
  const response = await fetch(api + path, body && {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': randomUUID() },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json(), ms: performance.now() - startedAt };
}

/** Sends `total` requests, `atOnce` at a time. */
async function load(name: string, total: number, atOnce: number, send: (i: number) => ReturnType<typeof call>) {
  const times: number[] = [];
  let ok = 0;
  let next = 0;
  await Promise.all(Array.from({ length: atOnce }, async () => {
    while (next < total) {
      const { status, ms } = await send(next++);
      times.push(ms);
      if (status < 300) ok++;
    }
  }));
  times.sort((x, y) => x - y);
  const at = (share: number) => `${Math.round(times[Math.floor((times.length - 1) * share)]!)}ms`;
  check(ok === total, `${name}: ${ok} of ${total} succeeded, median ${at(0.5)}, p95 ${at(0.95)}, slowest ${at(1)}`);
}

function check(passed: boolean, message: string): void {
  console.log(`${passed ? 'PASS' : 'FAIL'}  ${message}`);
  if (!passed) failed = true;
}

const total = async () => (await call('/system/balance')).body.total_balance_cents as number;
const walletOf = async (tenant: string) => (await call(`/tenants/${tenant}/accounts`)).body.accounts[0].id as string;

const before = await total();
const [walletA, walletB] = [await walletOf(a), await walletOf(b)];

await load('1,000 opposing transfers, 50 at once', 1_000, 50, (i) => call('/transfers', {
  from_account_id: i % 2 ? walletA : walletB,
  to_account_id: i % 2 ? walletB : walletA,
  amount_cents: 1,
}));
await load('100 simultaneous analytics refreshes', 100, 100, () => call(`/tenants/${a}/analytics`));

const burst = (await call('/simulations/webhooks', { slow_tenant: slow, healthy_tenant: healthy })).body;
check(
  burst.healthy_delivered === burst.events_per_merchant,
  `Webhook burst: healthy merchant got ${burst.healthy_delivered} of ${burst.events_per_merchant} in ${burst.duration_ms}ms, slow merchant got ${burst.slow_delivered}`,
);
const after = await total();
check(after === before, `Total money: ${before} cents before, ${after} after`);
process.exitCode = failed ? 1 : 0;
