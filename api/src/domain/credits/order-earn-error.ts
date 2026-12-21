import { ConflictException } from '@nestjs/common';
import { OrderAlreadyEarnedError } from '#infra/db/repositories/credits.repository.js';

/** The 409 `code` of an earn whose order number already earned points (one earn per order). */
export const ORDER_ALREADY_EARNED = 'ORDER_ALREADY_EARNED';

/**
 * An earn for an order number that already earned, as a 409 naming the earn that holds it, so the
 * store can open that transaction. Anything else is returned as it was.
 */
export function mapOrderAlreadyEarned(error: unknown): unknown {
  if (!(error instanceof OrderAlreadyEarnedError)) return error;
  return new ConflictException({
    statusCode: 409,
    error: 'Conflict',
    code: ORDER_ALREADY_EARNED,
    message: error.message,
    receiptReference: error.receiptReference,
    transactionId: error.transactionId,
  });
}
