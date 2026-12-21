import { emailApplicationDecision } from '#domain/identity/application-email.js';
import { ConsoleOrganizationsRepository } from '#infra/db/repositories/console-organizations.repository.js';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import {
  DEFAULT_SUSPENSION_NOTICE_DAYS,
  IMMEDIATE_SUSPENSION_REASONS,
  MAX_SUSPENSION_NOTICE_DAYS,
  MIN_SUSPENSION_NOTICE_DAYS,
  ORGANIZATION_SUSPENSION_REASONS,
  type GovernanceProposal,
  type OrganizationSuspensionReason,
  CHANGE_REQUEST_REJECT_REASONS,
  CHANGE_REQUEST_REJECT_REASONS_SHOWN,
  type ChangeRequestRejectReason,
} from '@octap/contracts';
import { readReason, type Reason } from '../reasons/reason-input.js';
import { OrganizationSuspensionsRepository } from '#infra/db/repositories/organization-suspensions.repository.js';
import { OrganizationClosuresRepository } from '#infra/db/repositories/organization-closures.repository.js';
import { OutboundEmailsService } from '#domain/mail/outbound-emails.service.js';
import { suspensionEmailComposer } from './suspension-email.js';
import { closureEmailComposer } from './closure-email.js';
import { OrganizationClosureService } from './organization-closure.service.js';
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

/** The words the Owner reads for each reject reason they are shown. */
const CHANGE_REQUEST_REJECT_TEXT: Record<ChangeRequestRejectReason, string> = {
  DOCUMENTS_MISMATCH: "The documents don't match the details",
  INCOMPLETE: 'Some details are missing',
  AGAINST_RULES: "OctaP's rules don't allow this change",
  SUSPECTED_FRAUD: "The request doesn't meet OctaP's requirements",
  OTHER: 'Other',
};
/** What the Owner reads for an internal reason. */
const CHANGE_REQUEST_REJECT_INTERNAL_TEXT = CHANGE_REQUEST_REJECT_TEXT.SUSPECTED_FRAUD;

/** Changes to a live program's rules (`program_rule_changes`), all Owner-confirmed. */
const PROGRAM_RULE_REQUESTS = ['UPDATE_POINT_VALUE', 'UPDATE_POINT_EXPIRY', 'UPDATE_NOTICE_PERIOD'];
const REQUEST_TYPES = [
  'UPDATE_PROFILE',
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
 * organization's Owner proposes them. None waits for a System Admin any more: the set-up and every
 * rule change apply once the Owner types the slug, a top-up within the cap at once, and a cap change
 * with the Owner's email code.
 */
const OWNER_PROPOSED = [
  'PROVISION_PROGRAM',
  'BUDGET_TOP_UP',
  'UPDATE_EARN_RATE',
  'PROGRAM_CAP_CHANGE',
  ...PROGRAM_RULE_REQUESTS,
];
/**
 * The requests an Owner confirms by typing the organization's slug: the program's set-up and every
 * change to its rules, which then apply without review (OCT-407), and closing the organization (#19).
 */
const CONFIRMED_TYPES = ['PROVISION_PROGRAM', 'UPDATE_EARN_RATE', ...PROGRAM_RULE_REQUESTS, 'DEACTIVATE'];
@Injectable()
export class AdministrationService {
  constructor(
    private readonly governance: GovernanceRepository,
    private readonly suspensions: OrganizationSuspensionsRepository,
    private readonly outbound: OutboundEmailsService,
    private readonly closures: OrganizationClosuresRepository,
    private readonly closings: OrganizationClosureService,
    @Optional() private readonly organizations?: ConsoleOrganizationsRepository,
  ) {}
  private reason(value: unknown) {
    if (typeof value !== 'string' || !value.trim() || value.length > 1000)
      throw new BadRequestException('A reason of 1–1000 characters is required');
    return value.trim();
  }
  /**
   * `emailCodeVerified`: the console guard checked the caller's email code for this request
   * (`ConsoleRequest.emailCodeVerified`). A budget cap change applies only with it, so a path that
   * skipped the guard can't change the cap.
   */
  async propose(
    actor: string,
    orgId: string,
    body: Record<string, unknown>,
    platform: boolean,
    emailCodeVerified = false,
  ) {
    const reason = this.reason(body?.reason);
    if (!platform && body?.requestType === 'UPDATE_PROFILE')
      throw new BadRequestException('Use the organization profile endpoint to change the display name directly');
    if (body?.requestType === 'TRANSFER_OWNERSHIP')
      throw new BadRequestException(
        'Ownership is not transferred: ask for a founder change with its documents at POST /v1/console/organizations/:organizationId/founder-change',
      );
    if (!REQUEST_TYPES.includes(String(body?.requestType))) throw new BadRequestException('Invalid request type');
    if (platform && OWNER_PROPOSED.includes(String(body.requestType)))
      throw new ForbiddenException("Program terms are set by the organization's Owner");
    const confirmation = body.confirmation;
    if (confirmation !== undefined) {
      if (!CONFIRMED_TYPES.includes(String(body.requestType)))
        throw new BadRequestException('confirmation is only for the program set-up, a change to its rules, or closing');
      if (typeof confirmation !== 'string' || confirmation.length > 100)
        throw new BadRequestException('confirmation must be the organization slug');
    }
    const payload = body.payload ?? {};
    if (!payload || typeof payload !== 'object' || Array.isArray(payload))
      throw new BadRequestException('Invalid payload');
    const input = payload as Record<string, unknown>;
    const allowed =
      body.requestType === 'UPDATE_PROFILE'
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
                        : // Why OctaP closes it, and whether at once; an Owner's closing carries nothing (#19).
                          body.requestType === 'DEACTIVATE' && platform
                          ? ['reasonCode', 'immediate']
                          : [];
    if (Object.keys(input).some((key) => !allowed.includes(key)))
      throw new BadRequestException('Unexpected request fields');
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
        // A budget cap change needs the code from the Owner's own sign-in email, checked by the
        // console guard for this request; a System Admin can't propose one.
        { ownerVerified: !platform && body.requestType === 'PROGRAM_CAP_CHANGE' && emailCodeVerified },
      );
    } catch (error) {
      // Each refusal says why.
      if (error instanceof ConsoleAccessError) throw new ForbiddenException(error.message || 'Owner access required');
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
  /**
   * OctaP suspends an organization (OCT-439): after `noticeDays` (5–30, 7 by default), or at once
   * (0) for fraud, a security incident or a legal request.
   */
  async suspend(actor: string, orgId: string, body: Record<string, unknown>) {
    const reason = this.reason(body?.reason);
    if (!ORGANIZATION_SUSPENSION_REASONS.includes(body?.reasonCode as OrganizationSuspensionReason))
      throw new BadRequestException(`reasonCode must be one of ${ORGANIZATION_SUSPENSION_REASONS.join(', ')}`);
    const reasonCode = body.reasonCode as OrganizationSuspensionReason;
    const notice = body?.notice;
    if (notice !== undefined && notice !== null && (typeof notice !== 'string' || notice.length > 1000))
      throw new BadRequestException('notice must be text of at most 1000 characters');
    const noticeDays = body?.noticeDays ?? DEFAULT_SUSPENSION_NOTICE_DAYS;
    if (
      !Number.isInteger(noticeDays) ||
      (noticeDays as number) < 0 ||
      (noticeDays as number) > MAX_SUSPENSION_NOTICE_DAYS
    )
      throw new BadRequestException(`noticeDays must be a whole number of days, 0–${MAX_SUSPENSION_NOTICE_DAYS}`);
    if (noticeDays === 0 && !(IMMEDIATE_SUSPENSION_REASONS as readonly string[]).includes(reasonCode))
      throw new BadRequestException(
        `Only ${IMMEDIATE_SUSPENSION_REASONS.join(', ')} suspend at once; give the organization at least ${MIN_SUSPENSION_NOTICE_DAYS} days of notice`,
      );
    if ((noticeDays as number) > 0 && (noticeDays as number) < MIN_SUSPENSION_NOTICE_DAYS)
      throw new BadRequestException(
        `noticeDays is 0 (at once) or ${MIN_SUSPENSION_NOTICE_DAYS}–${MAX_SUSPENSION_NOTICE_DAYS}: a suspension with notice gives at least ${MIN_SUSPENSION_NOTICE_DAYS} days`,
      );
    return this.withHttpErrors(() =>
      this.suspensions.suspend(
        actor,
        orgId,
        {
          reasonCode,
          reason,
          notice: typeof notice === 'string' && notice.trim() ? notice.trim() : null,
          noticeDays: noticeDays as number,
        },
        suspensionEmailComposer(this.outbound),
      ),
    );
  }
  /** OctaP lifts its suspension at once (OCT-439). */
  async reinstate(actor: string, orgId: string, body: Record<string, unknown>) {
    const reason = this.reason(body?.reason);
    return this.withHttpErrors(() =>
      this.suspensions.reinstate(actor, orgId, reason, suspensionEmailComposer(this.outbound)),
    );
  }
  /** OctaP cancels a suspension it scheduled, before it takes effect (OCT-439). */
  async cancelSuspension(actor: string, orgId: string, body: Record<string, unknown>) {
    const reason = this.reason(body?.reason);
    return this.withHttpErrors(() =>
      this.suspensions.cancelScheduled(actor, orgId, reason, suspensionEmailComposer(this.outbound)),
    );
  }
  /** What suspending the organization would stop (OCT-439). */
  async suspensionImpact(actor: string, orgId: string) {
    return this.withHttpErrors(() => this.suspensions.impact(actor, orgId));
  }
  /** Where closing the organization stands and what it would end (#19), for its active Owners. */
  async closure(actor: string, orgId: string) {
    return this.withHttpErrors(() => this.closures.view(actor, orgId), null);
  }
  /**
   * Any Owner withdraws a closing request, or cancels an approved closing before it happens (#19); what
   * was ended and refunded at approval stays so.
   */
  async cancelClosure(actor: string, orgId: string) {
    return this.withHttpErrors(() => this.closures.cancel(actor, orgId, closureEmailComposer(this.outbound)), null);
  }
  /**
   * The repositories' refusals as HTTP errors. `forbidden` is what a refused access says; null keeps
   * the refusal's own words (an Owner's route says who may).
   */
  private async withHttpErrors<T>(
    work: () => Promise<T>,
    forbidden: string | null = 'System Admin role required',
    notFound = 'Organization not found',
  ): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof ConsoleAccessError) throw new ForbiddenException(forbidden ?? error.message);
      if (error instanceof ConsoleConflictError) throw new ConflictException(error.message);
      if (error instanceof ConsoleNotFoundError) throw new NotFoundException(notFound);
      throw error;
    }
  }
  /**
   * Rejects a change request (role gaps, Hiếu 2026-12-21): with a reason from
   * `CHANGE_REQUEST_REJECT_REASONS` and a note, the Owner reads the reason's words and the note, or one
   * plain sentence for an internal reason; OctaP keeps the code and the note. `reason` alone, as
   * before, is still accepted.
   */
  async reject(actor: string, id: string, input: unknown) {
    const body = (input ?? {}) as Record<string, unknown>;
    if (body.reasonCode === undefined) return this.decide(actor, id, false, body.reason);
    const picked = readReason(input, CHANGE_REQUEST_REJECT_REASONS);
    const shown = (CHANGE_REQUEST_REJECT_REASONS_SHOWN as readonly string[]).includes(picked.reasonCode);
    const words = shown
      ? `${CHANGE_REQUEST_REJECT_TEXT[picked.reasonCode]}${picked.note ? `: ${picked.note}` : ''}`
      : CHANGE_REQUEST_REJECT_INTERNAL_TEXT;
    return this.decide(actor, id, false, words, picked);
  }
  async decide(
    actor: string,
    id: string,
    approve: boolean,
    reason: unknown,
    picked?: Reason<ChangeRequestRejectReason>,
  ) {
    const reviewReason = this.reason(reason);
    const result = await this.withHttpErrors(
      () => this.governance.decide(actor, id, approve, reviewReason, closureEmailComposer(this.outbound), picked),
      undefined,
      'Request not found',
    );
    // An application's applicant hears of the decision (nothing for any other request).
    if (this.organizations) await emailApplicationDecision(this.organizations, this.outbound, id);
    // A System Admin's immediate closing (#19): the members' refunds, then the archive, now.
    if ('closeNow' in result) {
      const { closeNow, ...decided } = result;
      if (closeNow) await this.closings.closeNow(decided.organizationId);
      return decided;
    }
    return result;
  }
}
