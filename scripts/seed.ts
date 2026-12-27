// Creates the demo merchants and recipients. Safe to run again: existing balances are kept.
import { randomBytes } from 'node:crypto';
import { createPool, withTransaction } from '../src/shared/db.ts';
import { DEMO_RECIPIENT_IDS, DEMO_TENANTS } from './demo-accounts.ts';

const apiUrl = process.env.API_URL ?? 'http://localhost:3000';
const pool = createPool();
try {
  await withTransaction(pool, async (client) => {
    for (const { id, name, balanceCents } of DEMO_TENANTS) {
      // On a second run only the mock's address is refreshed; a URL someone registered is left alone.
      await client.query(
        `INSERT INTO tenants AS t (id, name, webhook_url, webhook_secret) VALUES ($1, $2, $3, $4)
         ON CONFLICT (id) DO UPDATE SET webhook_url = excluded.webhook_url
         WHERE t.webhook_url LIKE '%/mock-webhook/%'`,
        [id, name, `${apiUrl}/mock-webhook/${id}`, randomBytes(32).toString('hex')],
      );
      await client.query(
        'INSERT INTO accounts (tenant_id, balance_cents) VALUES ($1, $2) ON CONFLICT (tenant_id) DO NOTHING',
        [id, balanceCents],
      );
    }
    await client.query(
      'INSERT INTO accounts (id) SELECT unnest($1::uuid[]) ON CONFLICT (id) DO NOTHING',
      [DEMO_RECIPIENT_IDS],
    );
  });
  console.log(`Demo data ready: ${DEMO_TENANTS.length} merchants, ${DEMO_RECIPIENT_IDS.length} recipients`);
} finally {
  await pool.end();
}
