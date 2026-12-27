import { setTimeout as sleep } from 'node:timers/promises';
import { createPool } from '../shared/db.ts';
import { processNextBatch } from './process-batch.ts';

const POLL_INTERVAL_MS = 1_000;

const pool = createPool();
const stop = new AbortController();
process.once('SIGTERM', () => stop.abort());
process.once('SIGINT', () => stop.abort());

const log = (level: string, msg: string, extra: object = {}) =>
  console.log(JSON.stringify({ level, time: Date.now(), msg, ...extra }));

// Batches a crashed worker left behind come first, at startup and after any error.
let resumeInterrupted = true;
log('info', 'worker started');
while (!stop.signal.aborted) {
  try {
    if (await processNextBatch(pool, { resumeInterrupted, signal: stop.signal })) continue;
    if (resumeInterrupted) {
      resumeInterrupted = false;
      continue;
    }
  } catch (error) {
    log('error', 'batch processing failed, will retry', { error: String(error) });
    resumeInterrupted = true;
  }
  await sleep(POLL_INTERVAL_MS, undefined, { signal: stop.signal }).catch(() => {});
}
await pool.end();
log('info', 'worker stopped');
