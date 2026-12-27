import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { config } from '../shared/config.ts';
import { createPool } from '../shared/db.ts';
import { buildApp } from './app.ts';

const pool = createPool();
const dashboard = fileURLToPath(new URL('../../web/dist', import.meta.url));
const app = buildApp({ pool, logger: true, ...(existsSync(dashboard) ? { dashboard } : {}) });

async function shutdown(): Promise<void> {
  // Clients can keep unused connections open, and closing would wait for them.
  setTimeout(() => app.server.closeAllConnections(), 3_000).unref();
  await app.close();
  await pool.end();
}
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);

await app.listen({ port: config.port, host: '0.0.0.0' });
