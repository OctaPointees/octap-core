import { ConflictException, NotFoundException } from '@nestjs/common';
import { HoldCancelError } from '#infra/db/repositories/credits.repository.js';

/** A cancel refused (role gaps) as its HTTP answer: 404, or 409 once it settled or the customer signed. */
export function mapHoldCancelError(error: unknown): never {
  if (error instanceof HoldCancelError) {
    if (error.kind === 'NOT_FOUND')
      throw new NotFoundException('No redemption or voucher use waiting to be signed was found');
    if (error.kind === 'SIGNED')
      throw new ConflictException(
        'The customer already signed; it is being settled. Reverse it once it settles instead',
      );
    throw new ConflictException(`It already ended (current status: ${error.status}); there is nothing to cancel`);
  }
  throw error;
}
