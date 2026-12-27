import fastifyStatic from '@fastify/static';
import Fastify from 'fastify';
import type { FastifyError, FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { config } from '../shared/config.ts';
import { errorResponse } from '../shared/idempotency.ts';
import { httpDuration, register } from '../shared/metrics.ts';
import { Cache } from './cache.ts';
import { registerAnalyticsRoutes } from './routes/analytics.ts';
import { registerBalanceRoutes } from './routes/balances.ts';
import { registerMockWebhookRoutes } from './routes/mock-webhook.ts';
import { registerPayoutBatchRoutes } from './routes/payout-batches.ts';
import { registerPayoutRoutes } from './routes/payouts.ts';
import { registerSimulationRoutes } from './routes/simulations.ts';
import { registerTenantRoutes } from './routes/tenants.ts';
import { registerTransferRoutes } from './routes/transfers.ts';
import { registerWebhookRoutes } from './routes/webhooks.ts';

export type AppOptions = {
  pool: Pool;
  redisUrl?: string;
  /** How long the mock webhook receiver waits in `delay` mode. */
  mockDelayMs?: number;
  /** Folder with the built dashboard, served at `/`. */
  dashboard?: string;
  logger?: boolean;
};

export function buildApp(deps: AppOptions): FastifyInstance {
  const app = Fastify({
    logger: deps.logger ?? false,
    // By default Fastify turns "100" into 100 and drops unknown fields. Money input must be exact.
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false } },
  });

  app.setErrorHandler((error: FastifyError, request, reply) => {
    const status = error.statusCode ?? 500;
    if (status < 500) {
      return reply.code(status).send(errorResponse(status, 'INVALID_REQUEST', error.message).body);
    }
    request.log.error(error);
    return reply.code(500).send(errorResponse(500, 'INTERNAL_ERROR', 'Something went wrong').body);
  });

  app.addHook('onResponse', async (request, reply) => {
    const route = request.routeOptions.url ?? 'unknown';
    httpDuration.observe({ method: request.method, route, status: reply.statusCode }, reply.elapsedTime / 1000);
  });

  app.get('/metrics', async (_request, reply) => reply.type(register.contentType).send(await register.metrics()));

  app.get('/health', async () => {
    await deps.pool.query('SELECT 1');
    return { status: 'ok' };
  });

  if (deps.dashboard) app.register(fastifyStatic, { root: deps.dashboard });
  registerTenantRoutes(app, deps.pool);
  registerTransferRoutes(app, deps.pool);
  registerBalanceRoutes(app, deps.pool);
  registerPayoutBatchRoutes(app, deps.pool);
  registerPayoutRoutes(app, deps.pool);
  registerWebhookRoutes(app, deps.pool);
  registerMockWebhookRoutes(app, deps.pool, deps.mockDelayMs);

  const cache = new Cache(deps.redisUrl ?? config.redisUrl);
  app.addHook('onReady', () => cache.connect());
  app.addHook('onClose', async () => cache.close());
  registerAnalyticsRoutes(app, deps.pool, cache);
  registerSimulationRoutes(app, deps.pool);
  return app;
}
