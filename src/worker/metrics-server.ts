import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { register } from '../shared/metrics.ts';

/** The worker has no API, so it needs a small server of its own for Prometheus to read. */
export function startMetricsServer(port: number): Server {
  return createServer(async (request, response) => {
    if (request.url !== '/metrics') return void response.writeHead(404).end();
    response.writeHead(200, { 'content-type': register.contentType }).end(await register.metrics());
  }).listen(port);
}
