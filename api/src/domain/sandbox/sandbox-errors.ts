import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { OperationPayloadConflictError } from '#infra/db/repositories/operations.repository.js';
import { SandboxInsufficientPointsError, SandboxVoucherError } from '#infra/db/repositories/sandbox.repository.js';
import { mapMemberEligibilityError } from '../credits/member-eligibility-error.js';

/** A sandbox refusal as the live route's answer. */
export function mapSandboxVoucherError(error: unknown): never {
  if (error instanceof SandboxVoucherError) {
    if (error.kind === 'NOT_FOUND') throw new NotFoundException(error.message);
    if (error.kind === 'CONFLICT') throw new ConflictException(error.message);
    throw new BadRequestException(error.message);
  }
  if (error instanceof OperationPayloadConflictError) throw new ConflictException(error.message);
  if (error instanceof SandboxInsufficientPointsError) throw new BadRequestException('Insufficient points');
  throw mapMemberEligibilityError(error);
}

/** Base64 of a JSON marker: signable bytes for a client, plainly not a Sui transaction. */
export function placeholderBytes(digest: string): string {
  return Buffer.from(JSON.stringify({ sandbox: true, digest })).toString('base64');
}
