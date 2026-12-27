import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { FastifyError, FastifyInstance, FastifyReply } from 'fastify';
import type { Pool } from 'pg';
import { config } from '../../shared/config.ts';
import { toCsvLine } from '../../shared/csv.ts';
import { errorResponse, hashRequest, withIdempotency } from '../../shared/idempotency.ts';
import type { ApiResponse } from '../../shared/idempotency.ts';
import { requireIdempotencyKey } from '../idempotency-key.ts';
import { receiveCsv, UploadRejected } from '../receive-csv.ts';
import { idParamsSchema } from '../schemas.ts';

type IdParams = { Params: { id: string } };
const ERROR_PAGE_SIZE = 1_000;

const send = (reply: FastifyReply, response: ApiResponse) => reply.code(response.status).send(response.body);

export function registerPayoutBatchRoutes(app: FastifyInstance, pool: Pool): void {
  app.register(async (scope) => registerUpload(scope, pool));

  app.get<IdParams>('/payout-batches/:id', { schema: { params: idParamsSchema } }, async (request, reply) => {
    const { rows } = await pool.query(
      `SELECT id, tenant_id, status, total_rows, processed_rows, error_rows,
              created_at, started_at, finished_at,
              CASE WHEN started_at IS NULL THEN 0
                   ELSE round(processed_rows / greatest(extract(epoch FROM coalesce(finished_at, now()) - started_at), 0.001))::int
              END AS rows_per_second
       FROM payout_batches WHERE id = $1`,
      [request.params.id],
    );
    return rows[0] ?? send(reply, batchNotFound());
  });

  app.get<IdParams>('/payout-batches/:id/errors.csv', { schema: { params: idParamsSchema } }, async (request, reply) => {
    const { id } = request.params;
    const { rowCount } = await pool.query('SELECT 1 FROM payout_batches WHERE id = $1', [id]);
    if (rowCount === 0) return send(reply, batchNotFound());

    return reply
      .type('text/csv; charset=utf-8')
      .header('content-disposition', `attachment; filename="batch-${id}-errors.csv"`)
      .send(Readable.from(errorReport(pool, id)));
  });
}

/** Only this route accepts CSV, and it accepts nothing else. */
function registerUpload(scope: FastifyInstance, pool: Pool): void {
  scope.removeAllContentTypeParsers();
  scope.addContentTypeParser('text/csv', (_request, payload, done) => done(null, payload));
  scope.setErrorHandler((error: FastifyError, request, reply) => {
    request.raw.resume(); // Discard the rest of the body, so the client can read our answer.
    if (error instanceof UploadRejected) return send(reply, error.response);
    if (error.statusCode === 415) {
      return send(reply, errorResponse(415, 'UNSUPPORTED_FILE_TYPE', 'Send the file with Content-Type: text/csv'));
    }
    throw error; // Everything else goes to the app's error handler.
  });

  scope.post<IdParams & { Body: Readable }>(
    '/tenants/:id/payout-batches',
    { schema: { params: idParamsSchema } },
    async (request, reply) => {
      const key = requireIdempotencyKey(request, reply);
      if (key === undefined) return reply;

      const tenantId = request.params.id.toLowerCase();
      const tenant = await pool.query('SELECT 1 FROM tenants WHERE id = $1', [tenantId]);
      if (tenant.rowCount === 0) throw new UploadRejected(404, 'TENANT_NOT_FOUND', 'The tenant does not exist');

      const batchId = randomUUID();
      const path = join(config.uploadDir, `${batchId}.csv`);
      const { rowCount, sha256 } = await receiveCsv(request.body, config.uploadDir, path);

      // If this throws, the commit may still have happened, so the file is kept on purpose.
      let created = false;
      const hash = hashRequest(['POST /tenants/:id/payout-batches', tenantId, sha256]);
      const response = await withIdempotency(pool, { key, hash }, async (client) => {
        await client.query(
          'INSERT INTO payout_batches (id, tenant_id, total_rows) VALUES ($1, $2, $3)',
          [batchId, tenantId, rowCount],
        );
        created = true;
        return { status: 202, body: { id: batchId, tenant_id: tenantId, status: 'PENDING', total_rows: rowCount } };
      });
      if (!created) await rm(path, { force: true }); // A retry: the first upload's file is the one in use.
      return send(reply, response);
    },
  );
}

/** Reads one page at a time: a report can have as many lines as the uploaded file. */
async function* errorReport(pool: Pool, batchId: string): AsyncGenerator<string> {
  yield toCsvLine(['row_number', 'external_ref', 'error']);
  let lastRow = 0;
  while (true) {
    const { rows } = await pool.query<{ row_number: number; external_ref: string | null; error: string }>(
      `SELECT row_number, external_ref, error FROM batch_row_errors
       WHERE batch_id = $1 AND row_number > $2 ORDER BY row_number LIMIT $3`,
      [batchId, lastRow, ERROR_PAGE_SIZE],
    );
    if (rows.length > 0) {
      yield rows.map((row) => toCsvLine([row.row_number, row.external_ref, row.error])).join('');
    }
    if (rows.length < ERROR_PAGE_SIZE) return;
    lastRow = rows.at(-1)!.row_number;
  }
}

function batchNotFound(): ApiResponse {
  return errorResponse(404, 'BATCH_NOT_FOUND', 'The batch does not exist');
}
