import Fastify from 'fastify';
import type { FastifyError, FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { errorResponse } from '../shared/idempotency.ts';
import { config } from '../shared/config.ts';
import { Cache } from './cache.ts';
import { registerAnalyticsRoutes } from './routes/analytics.ts';
import { registerBalanceRoutes } from './routes/balances.ts';
import { registerPayoutBatchRoutes } from './routes/payout-batches.ts';
import { registerPayoutRoutes } from './routes/payouts.ts';
import { registerTransferRoutes } from './routes/transfers.ts';
import { registerWebhookRoutes } from './routes/webhooks.ts';

export function buildApp(deps: { pool: Pool; redisUrl?: string; logger?: boolean }): FastifyInstance {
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

  app.get('/health', async () => {
    await deps.pool.query('SELECT 1');
    return { status: 'ok' };
  });

  registerTransferRoutes(app, deps.pool);
  registerBalanceRoutes(app, deps.pool);
  registerPayoutBatchRoutes(app, deps.pool);
  registerPayoutRoutes(app, deps.pool);
  registerWebhookRoutes(app, deps.pool);

  const cache = new Cache(deps.redisUrl ?? config.redisUrl);
  app.addHook('onReady', () => cache.connect());
  app.addHook('onClose', async () => cache.close());
  registerAnalyticsRoutes(app, deps.pool, cache);
  return app;
}
