import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';

/** Lets the dashboard offer a choice of merchants. */
export function registerTenantRoutes(app: FastifyInstance, pool: Pool): void {
  app.get('/tenants', async () => {
    const { rows } = await pool.query('SELECT id, name FROM tenants ORDER BY created_at, id LIMIT 100');
    return { tenants: rows };
  });
}
