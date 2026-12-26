import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/api/app.ts';
import { createPool } from '../src/shared/db.ts';

const pool = createPool();
let app: FastifyInstance;
before(() => { app = buildApp({ pool }); });
after(async () => { await app.close(); await pool.end(); });

test('the API starts and can reach PostgreSQL', async () => {
  const response = await app.inject({ method: 'GET', url: '/health' });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), { status: 'ok' });
});

test('PostgreSQL runs with the 25-connection limit from the assignment', async () => {
  const { rows } = await pool.query('SHOW max_connections');
  assert.equal(rows[0].max_connections, '25');
});
