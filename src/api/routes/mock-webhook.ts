import { setTimeout as sleep } from 'node:timers/promises';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { tenantNotFound } from '../errors.ts';
import { idParamsSchema } from '../schemas.ts';

type Mode = '200' | '500' | 'delay';
type IdParams = { Params: { id: string } };

const modeBodySchema = {
  type: 'object',
  required: ['mode'],
  properties: { mode: { type: 'string', enum: ['200', '500', 'delay'] } },
};

/** Plays the part of each merchant's server. Modes are kept in memory, so a restart resets them to 200. */
export function registerMockWebhookRoutes(app: FastifyInstance, pool: Pool, delayMs = 10_000): void {
  const modes = new Map<string, Mode>();
  const modeOf = (tenantId: string) => modes.get(tenantId.toLowerCase()) ?? '200';

  app.post<IdParams>('/mock-webhook/:id', { schema: { params: idParamsSchema } }, async (request, reply) => {
    const mode = modeOf(request.params.id);
    if (mode === '500') return reply.code(500).send({ received: false });
    if (mode === 'delay') await sleep(delayMs);
    return { received: true };
  });

  app.get<IdParams>('/mock-webhook/:id/mode', { schema: { params: idParamsSchema } }, async (request, reply) => {
    if (await tenantExists(request.params.id)) return { mode: modeOf(request.params.id) };
    const missing = tenantNotFound();
    return reply.code(missing.status).send(missing.body);
  });

  app.put<IdParams & { Body: { mode: Mode } }>(
    '/mock-webhook/:id/mode',
    { schema: { params: idParamsSchema, body: modeBodySchema } },
    async (request, reply) => {
      if (await tenantExists(request.params.id)) {
        modes.set(request.params.id.toLowerCase(), request.body.mode);
        return { mode: request.body.mode };
      }
      const missing = tenantNotFound();
      return reply.code(missing.status).send(missing.body);
    },
  );

  async function tenantExists(id: string): Promise<boolean> {
    return (await pool.query('SELECT 1 FROM tenants WHERE id = $1', [id])).rowCount === 1;
  }
}
