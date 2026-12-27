import { createServer } from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import type { FastifyInstance } from 'fastify';
import { createAccount, createTenant, pool } from './helpers.ts';
import { addPayouts } from './read-helpers.ts';

export type Received = { at: number; path: string; headers: IncomingHttpHeaders; raw: string; body: any };
type Answer = { status?: number; delayMs?: number; headers?: Record<string, string> };

/** A merchant's server that records every request and answers however the test wants. */
export async function startReceiver(answer: (request: Received, count: number) => Answer = () => ({})) {
  const received: Received[] = [];
  let open = 0;
  let maxOpen = 0;
  const server = createServer(async (req, res) => {
    maxOpen = Math.max(maxOpen, ++open);
    res.on('close', () => { open--; });
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const request = { at: Date.now(), path: req.url!, headers: req.headers, raw, body: JSON.parse(raw) };
    received.push(request);
    const { status = 200, delayMs = 0, headers = {} } = answer(request, received.length);
    if (delayMs > 0) await sleep(delayMs, undefined, { ref: false });
    res.writeHead(status, headers).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`,
    received,
    maxOpen: () => maxOpen,
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** Disconnects earlier tests' merchants, so their events are not sent during this one. */
export async function disconnectAllTenants(): Promise<void> {
  await pool.query('UPDATE tenants SET webhook_url = NULL WHERE webhook_url IS NOT NULL');
}

export async function registerWebhook(app: FastifyInstance, tenantId: string, url: unknown) {
  const response = await app.inject({ method: 'PUT', url: `/tenants/${tenantId}/webhook`, payload: { url } });
  return { status: response.statusCode, body: response.json() };
}

/** A tenant with `count` settled payouts, each with one SETTLED event waiting to be sent. */
export async function tenantWithEvents(count: number): Promise<{ tenantId: string; eventIds: string[] }> {
  const { tenantId } = await createTenant({ balanceCents: 0 });
  const to = await createAccount({ balanceCents: 0 });
  const payoutIds = await addPayouts(tenantId, Array.from({ length: count }, () => ({ to })));
  return { tenantId, eventIds: await addEvents(tenantId, payoutIds, 'SETTLED', 2) };
}

export async function addEvents(tenantId: string, payoutIds: string[], payoutStatus: string, version: number): Promise<string[]> {
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO webhook_events (tenant_id, payout_id, payout_status, version)
     SELECT $1, p, $3, $4 FROM unnest($2::uuid[]) AS p RETURNING id`,
    [tenantId, payoutIds, payoutStatus, version],
  );
  return rows.map((row) => row.id);
}

export async function eventOf(id: string) {
  const { rows } = await pool.query('SELECT * FROM webhook_events WHERE id = $1', [id]);
  return rows[0];
}

export async function countEvents(tenantId: string, status: string): Promise<number> {
  const { rows } = await pool.query(
    'SELECT count(*)::int AS count FROM webhook_events WHERE tenant_id = $1 AND status = $2',
    [tenantId, status],
  );
  return rows[0].count;
}
