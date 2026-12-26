import { readdir, readFile } from 'node:fs/promises';
import { createPool, withTransaction } from './db.ts';

const directory = new URL('../../migrations/', import.meta.url);
const pool = createPool();

try {
  await withTransaction(pool, async (client) => {
    // Only one process migrates at a time; the lock is released on commit.
    await client.query('SELECT pg_advisory_xact_lock(727001)');
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY)');
    const { rows } = await client.query<{ name: string }>('SELECT name FROM schema_migrations');
    const applied = new Set(rows.map((row) => row.name));

    const files = (await readdir(directory)).filter((name) => name.endsWith('.sql')).sort();
    for (const name of files.filter((file) => !applied.has(file))) {
      await client.query(await readFile(new URL(name, directory), 'utf8'));
      await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [name]);
      console.log(`applied ${name}`);
    }
  });
} finally {
  await pool.end();
}
