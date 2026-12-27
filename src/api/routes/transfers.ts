import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { errorResponse, hashRequest, withIdempotency } from '../../shared/idempotency.ts';
import { transferFunds } from '../../shared/transfers.ts';
import { requireIdempotencyKey } from '../idempotency-key.ts';
import { uuidSchema } from '../schemas.ts';

const bodySchema = {
  type: 'object',
  required: ['from_account_id', 'to_account_id', 'amount_cents'],
  additionalProperties: false,
  properties: {
    from_account_id: uuidSchema,
    to_account_id: uuidSchema,
    amount_cents: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
  },
};

type Body = { from_account_id: string; to_account_id: string; amount_cents: number };

export function registerTransferRoutes(app: FastifyInstance, pool: Pool): void {
  app.post<{ Body: Body }>('/transfers', { schema: { body: bodySchema } }, async (request, reply) => {
    const key = requireIdempotencyKey(request, reply);
    if (key === undefined) return reply;

    const input = {
      fromAccountId: request.body.from_account_id.toLowerCase(),
      toAccountId: request.body.to_account_id.toLowerCase(),
      amountCents: request.body.amount_cents,
    };
    if (input.fromAccountId === input.toAccountId) {
      const invalid = errorResponse(400, 'INVALID_REQUEST', 'The sender and receiver must be different accounts');
      return reply.code(invalid.status).send(invalid.body);
    }

    const hash = hashRequest(['POST /transfers', input.fromAccountId, input.toAccountId, input.amountCents]);
    const response = await withIdempotency(pool, { key, hash }, (client) => transferFunds(client, input));
    return reply.code(response.status).send(response.body);
  });
}
