import { createPool } from '../shared/db.ts';

// Entry point of the second deployable. Job processing arrives with the CSV worker step.
const pool = createPool();
await pool.query('SELECT 1');
console.log(JSON.stringify({ level: 'info', msg: 'worker connected, no jobs implemented yet' }));
await pool.end();
