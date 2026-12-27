import { errorResponse } from '../shared/idempotency.ts';
import type { ApiResponse } from '../shared/idempotency.ts';

export const tenantNotFound = (): ApiResponse =>
  errorResponse(404, 'TENANT_NOT_FOUND', 'The tenant does not exist');
