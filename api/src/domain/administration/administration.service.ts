import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { CapRaiseCode, ConsoleIdentity, GovernanceProposal } from '@octap/contracts';
import { normalizeDestination } from '#domain/otp/destination.js';
import { OneTimeCodesService, type CodeTarget } from '#domain/otp/one-time-codes.service.js';
import { GovernanceRepository } from '#infra/db/repositories/governance.repository.js';
import {
  ConsoleAccessError,
  ConsoleConflictError,
  ConsoleNotFoundError,
  ConsoleValidationError,
} from '#infra/db/repositories/console-organizations.repository.js';
import { UUID_PATTERN as uuid } from '#infra/db/repositories/console-access.js';
import {
  IDENTITY_FIELDS,
  IdentityInputError,
  parseIdentityChange,
  type IdentityChange,
} from '#infra/db/organization-identity.rules.js';
import {
  BUDGET_CAP_MESSAGE,
  isBudgetCap,
  PROVISION_PROGRAM_FIELDS,
  programTermsProblem,
} from '../organizations/program-terms.js';
/** Changes to a live program's rules (`program_rule_changes`), all Owner-confirmed. */
const PROGRAM_RULE_REQUESTS = ['UPDATE_POINT_VALUE', 'UPDATE_POINT_EXPIRY', 'UPDATE_NOTICE_PERIOD'];
const REQUEST_TYPES = [
  'UPDATE_PROFILE',
  'TRANSFER_OWNERSHIP',
  'DEACTIVATE',
  'SUSPEND',
  'REINSTATE',
  'BUDGET_TOP_UP',
  'UPDATE_IDENTITY',
  'UPDATE_EARN_RATE',
  'PROVISION_PROGRAM',
  'PROGRAM_CAP_CHANGE',
  ...PROGRAM_RULE_REQUESTS,
];
/**
 * The commercial terms of the loyalty program: the merchant chooses them, so only the
 * organization's Owner proposes them, and a System Admin only approves or rejects (a top-up within
 * the approved cap needs no decision).
 */
const OWNER_PROPOSED = [
  'PROVISION_PROGRAM',
  'BUDGET_TOP_UP',
  'UPDATE_EARN_RATE',
  'PROGRAM_CAP_CHANGE',
  ...PROGRAM_RULE_REQUESTS,
];
/**
 * The requests an Owner may confirm by typing the organization's slug, so they apply without review
 * (OCT-407): every change to the program's rules, and a budget cap change.
 */
const CONFIRMED_TYPES = ['UPDATE_EARN_RATE', 'PROGRAM_CAP_CHANGE', ...PROGRAM_RULE_REQUESTS];
/** The code that lets an Owner raise the budget cap without review goes to their own sign-in email. */
const capRaiseTarget = (email: string): CodeTarget => ({
  channel: 'EMAIL',
  destination: normalizeDestination('EMAIL', email),
  purpose: 'CAP_RAISE',
});
/** `minh@example.com` → `m***@example.com`: enough for the Owner to know which inbox to open. */
function maskEmail(email: string): string {
  const at = email.indexOf('@');
  return at <= 0 ? '***' : `${email[0]}***${email.slice(at)}`;
}
@Injectable()
export class AdministrationService {
  constructor(
    private readonly governance: GovernanceRepository,
    private readonly codes: OneTimeCodesService,
  ) {}
  /**
   * Sends the Owner a code at their own sign-in email, to raise the budget cap without review
   * (`verificationCode` on a `PROGRAM_CAP_CHANGE`). Only the organization's Owner may ask.
   */
  async capRaiseCode(identity: ConsoleIdentity, orgId: string, ip?: string): Promise<CapRaiseCode> {
    const membership = identity.organizations.find((org) => org.organizationId === orgId);
    if (membership?.persona !== 'BUSINESS_OWNER') throw new ForbiddenException('Owner access required');
    const issued = await this.codes.issue(capRaiseTarget(identity.user.email), { id: identity.user.id, ip });
    return {
      sentTo: maskEmail(identity.user.email),
      expiresAt: issued.expiresAt.toISOString(),
      resendAfter: issued.resendAfter.toISOString(),
    };
  }
  private reason(value: unknown) {
    if (typeof value !== 'string' || !value.trim() || value.length > 1000)
      throw new BadRequestException('A reason of 1–1000 characters is required');
    return value.trim();
  }
  /** `email`: the console user's sign-in email, where a `verificationCode` was sent. */
  async propose(actor: string, orgId: string, body: Record<string, unknown>, platform: boolean, email?: string) {
    const reason = this.reason(body?.reason);
    if (!platform && body?.requestType === 'UPDATE_PROFILE')
      throw new BadRequestException('Use the organization profile endpoint to change the display name directly');
    if (!REQUEST_TYPES.includes(String(body?.requestType))) throw new BadRequestException('Invalid request type');
    if (platform && OWNER_PROPOSED.includes(String(body.requestType)))
      throw new ForbiddenException(
        "Program terms are proposed by the organization's Owner; a System Admin approves or rejects them",
      );
    const confirmation = body.confirmation;
    if (confirmation !== undefined) {
      if (!CONFIRMED_TYPES.includes(String(body.requestType)))
        throw new BadRequestException('confirmation is only for a change to the program rules or its budget cap');
      if (typeof confirmation !== 'string' || confirmation.length > 100)
        throw new BadRequestException('confirmation must be the organization slug');
    }
    const verificationCode = body.verificationCode;
    if (verificationCode !== undefined) {
      if (platform || body.requestType !== 'PROGRAM_CAP_CHANGE' || !email)
        throw new BadRequestException('verificationCode is only for an Owner raising the budget cap');
      if (confirmation !== undefined)
        throw new BadRequestException('Send either confirmation or verificationCode, not both');
    }
    const payload = body.payload ?? {};
    if (!payload || typeof payload !== 'object' || Array.isArray(payload))
      throw new BadRequestException('Invalid payload');
    const input = payload as Record<string, unknown>;
    const allowed =
      body.requestType === 'TRANSFER_OWNERSHIP'
        ? ['targetUserId']
        : body.requestType === 'UPDATE_PROFILE'
          ? ['name']
          : body.requestType === 'BUDGET_TOP_UP'
            ? ['amount']
            : body.requestType === 'UPDATE_EARN_RATE'
              ? ['earnBps', 'flagReasons']
              : body.requestType === 'PROVISION_PROGRAM'
                ? PROVISION_PROGRAM_FIELDS
                : body.requestType === 'PROGRAM_CAP_CHANGE'
                  ? ['budgetCap']
                  : body.requestType === 'UPDATE_POINT_VALUE'
                    ? ['pointValueVnd']
                    : body.requestType === 'UPDATE_POINT_EXPIRY'
                      ? ['expiryMonths', 'flagReasons']
                      : body.requestType === 'UPDATE_NOTICE_PERIOD'
                        ? ['noticeDays']
                        : body.requestType === 'UPDATE_IDENTITY'
                          ? [...IDENTITY_FIELDS]
                          : [];
    if (Object.keys(input).some((key) => !allowed.includes(key)))
      throw new BadRequestException('Unexpected request fields');
    if (
      body.requestType === 'TRANSFER_OWNERSHIP' &&
      (typeof input.targetUserId !== 'string' || !uuid.test(input.targetUserId))
    )
      throw new BadRequestException('Valid targetUserId is required');
    if (
      body.requestType === 'UPDATE_PROFILE' &&
      (typeof input.name !== 'string' || input.name.trim().length < 2 || input.name.length > 160)
    )
      throw new BadRequestException('A display name of 2–160 characters is required');
    if (body.requestType === 'BUDGET_TOP_UP' && (!Number.isSafeInteger(input.amount) || (input.amount as number) < 1))
      throw new BadRequestException('A top-up amount must be a positive whole number of points');
    // The bands themselves (and the top membership level's) are checked against the program, in the
    // repository; here only the shape.
    if (body.requestType === 'UPDATE_EARN_RATE' && !Number.isSafeInteger(input.earnBps))
      throw new BadRequestException('earnBps must be a whole number of basis points');
    if (body.requestType === 'UPDATE_POINT_VALUE' && !Number.isSafeInteger(input.pointValueVnd))
      throw new BadRequestException('pointValueVnd must be a whole number of ₫');
    if (body.requestType === 'UPDATE_NOTICE_PERIOD' && !Number.isSafeInteger(input.noticeDays))
      throw new BadRequestException('noticeDays must be a whole number of days');
    if (
      body.requestType === 'UPDATE_POINT_EXPIRY' &&
      input.expiryMonths !== null &&
      !Number.isSafeInteger(input.expiryMonths)
    )
      throw new BadRequestException('expiryMonths must be a whole number of months, or null for never');
    if (body.requestType === 'PROVISION_PROGRAM') {
      const problem = programTermsProblem(input);
      if (problem) throw new BadRequestException(problem);
    }
    if (body.requestType === 'PROGRAM_CAP_CHANGE' && !isBudgetCap(input.budgetCap))
      throw new BadRequestException(BUDGET_CAP_MESSAGE);
    let identity: IdentityChange | undefined;
    if (body.requestType === 'UPDATE_IDENTITY') {
      try {
        identity = parseIdentityChange(input);
      } catch (error) {
        if (error instanceof IdentityInputError) throw new BadRequestException(error.message);
        throw error;
      }
      if (Object.keys(identity).length === 0) throw new BadRequestException('Send at least one legal detail to change');
    }
    // Checked last, once the request is well formed, since checking spends the code.
    if (verificationCode !== undefined && !(await this.codes.verify(capRaiseTarget(email!), verificationCode)))
      throw new BadRequestException('That code is wrong or has expired. Check it, or ask for a new code.');
    try {
      return await this.governance.propose(
        actor,
        orgId,
        {
          requestType: body.requestType,
          reason,
          payload: identity ?? payload,
          ...(confirmation !== undefined ? { confirmation } : {}),
        } as GovernanceProposal,
        platform,
        { ownerVerified: verificationCode !== undefined },
      );
    } catch (error) {
      if (error instanceof ConsoleAccessError) throw new ForbiddenException('Owner access required');
      if (error instanceof ConsoleConflictError) throw new ConflictException(error.message);
      if (error instanceof ConsoleValidationError) throw new BadRequestException(error.message);
      if (error instanceof ConsoleNotFoundError) throw new NotFoundException('Organization not found');
      throw error;
    }
  }
  async list(actor: string, query: Record<string, unknown>) {
    const limit = query.limit === undefined ? 25 : Number(query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new BadRequestException('Invalid limit');
    if (query.status !== undefined && !['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED'].includes(String(query.status)))
      throw new BadRequestException('Invalid status');
    for (const key of ['cursor', 'organizationId'])
      if (query[key] !== undefined && (typeof query[key] !== 'string' || !uuid.test(query[key])))
        throw new BadRequestException(`Invalid ${key}`);
    try {
      return await this.governance.list(actor, { ...query, limit });
    } catch (error) {
      if (error instanceof ConsoleAccessError) throw new ForbiddenException('System Admin role required');
      throw error;
    }
  }
  /** The organization's own requests, for an active Owner or Business Developer. */
  async listOwn(actor: string, orgId: string, query: Record<string, unknown>) {
    const limit = query.limit === undefined ? 25 : Number(query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new BadRequestException('Invalid limit');
    if (query.status !== undefined && !['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED'].includes(String(query.status)))
      throw new BadRequestException('Invalid status');
    if (
      query.requestType !== undefined &&
      ![...REQUEST_TYPES, 'CREATE_ORGANIZATION'].includes(String(query.requestType))
    )
      throw new BadRequestException('Invalid request type');
    if (query.cursor !== undefined && (typeof query.cursor !== 'string' || !uuid.test(query.cursor)))
      throw new BadRequestException('Invalid cursor');
    try {
      return await this.governance.listOwn(actor, orgId, {
        limit,
        cursor: query.cursor as string | undefined,
        status: query.status as string | undefined,
        requestType: query.requestType as string | undefined,
      });
    } catch (error) {
      if (error instanceof ConsoleAccessError) throw new ForbiddenException('Organization access is required');
      if (error instanceof ConsoleValidationError) throw new BadRequestException(error.message);
      if (error instanceof ConsoleNotFoundError) throw new NotFoundException('Organization not found');
      throw error;
    }
  }
  async decide(actor: string, id: string, approve: boolean, reason: unknown) {
    const reviewReason = this.reason(reason);
    try {
      return await this.governance.decide(actor, id, approve, reviewReason);
    } catch (error) {
      if (error instanceof ConsoleAccessError) throw new ForbiddenException('System Admin role required');
      if (error instanceof ConsoleConflictError) throw new ConflictException(error.message);
      if (error instanceof ConsoleNotFoundError) throw new NotFoundException('Request not found');
      throw error;
    }
  }
}
