import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';

export function buildApp(deps: { pool: Pool; logger?: boolean }): FastifyInstance {
  const app = Fastify({ logger: deps.logger ?? false });

  app.get('/health', async () => {
    await deps.pool.query('SELECT 1');
    return { status: 'ok' };
  });

  return app;
}
