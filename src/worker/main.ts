import { setTimeout as sleep } from 'node:timers/promises';
import { config } from '../shared/config.ts';
import { createPool } from '../shared/db.ts';
import { log } from '../shared/log.ts';
import { startMetricsServer } from './metrics-server.ts';
import { processNextBatch } from './process-batch.ts';
import { startWebhookSender } from './webhook-sender.ts';

const POLL_INTERVAL_MS = 1_000;

const pool = createPool();
const stop = new AbortController();
process.once('SIGTERM', () => stop.abort());
process.once('SIGINT', () => stop.abort());

// Runs alongside the loop below, so webhooks keep flowing while a large file is processed.
const webhooks = startWebhookSender(pool);
const metrics = startMetricsServer(config.workerMetricsPort);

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
metrics.close();
metrics.closeAllConnections();
await webhooks.stop();
await pool.end();
log('info', 'worker stopped');
