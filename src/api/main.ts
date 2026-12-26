import { config } from '../shared/config.ts';
import { createPool } from '../shared/db.ts';
import { buildApp } from './app.ts';

const pool = createPool();
const app = buildApp({ pool, logger: true });

async function shutdown(): Promise<void> {
  await app.close();
  await pool.end();
}
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);

await app.listen({ port: config.port, host: '0.0.0.0' });
