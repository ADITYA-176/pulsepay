import { collectDefaultMetrics, Counter, Histogram, register } from '@prometheus-io/client';

collectDefaultMetrics();
export { register };

export const httpDuration = new Histogram({
  name: 'http_request_duration_seconds',
  help: 'Time to answer API requests',
  labelNames: ['method', 'route', 'status'],
  buckets: [0.005, 0.01, 0.05, 0.1, 0.5, 1, 5, 15],
});
export const analyticsQueries = new Counter({
  name: 'analytics_queries_total',
  help: 'Times analytics were calculated from the database instead of the cache',
});
export const csvRows = new Counter({
  name: 'csv_rows_processed_total',
  help: 'CSV rows processed, by outcome',
  labelNames: ['result'], // settled, failed, rejected
});
export const webhookAttempts = new Counter({
  name: 'webhook_attempts_total',
  help: 'Webhook delivery attempts, by outcome',
  labelNames: ['result'], // delivered, failed
});
