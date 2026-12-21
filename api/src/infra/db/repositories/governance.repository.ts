import { Inject, Injectable } from '@nestjs/common';
import { cancelScheduledSuspension } from './organization-suspensions.repository.js';
import {
  closureNoticeDays,
  pauseClosure,
  resumeClosure,
  scheduleClosure,
  scheduledClosures,
  type ComposeClosureEmail,
} from './organization-closures.repository.js';
import { alias } from 'drizzle-orm/pg-core';
import { and, asc, desc, eq, getTableColumns, gt, inArray, lt, max, ne, or } from 'drizzle-orm';
import type {
  ChangeRequestCommand,
  ConsoleChangeRequest,
  GovernanceProposal,
  ChangeRequestRejectReason,
  GovernanceRequestType,
} from '@octap/contracts';
import {
  CHANGE_REQUEST_REJECT_REASONS_SHOWN,
  IMMEDIATE_SUSPENSION_REASONS,
  ORGANIZATION_SUSPENSION_REASONS,
} from '@octap/contracts';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { organizationChangeRequests, organizationChangeRequestSecrets, systemUsers } from '../schema/auth.schema.js';
import { organizationIdentityDetails, organizations } from '../schema/organizations.schema.js';
import { OrganizationIdentityCipher } from '../organization-identity.cipher.js';
import {
  applyIdentityChange,
  identityProblem,
  type IdentityChange,
  type IdentityState,
} from '../organization-identity.rules.js';
import { OrganizationVerificationsRepository } from './organization-verifications.repository.js';
import {
  ConsoleOrganizationsRepository,
  ConsoleAccessError,
  ConsoleConflictError,
  ConsoleNotFoundError,
  ConsoleValidationError,
  priorRejectionsOf,
} from './console-organizations.repository.js';
import { withInitialOwners, requireSystemAdmin } from './console-access.js';
import { acceptCommand, sumUnfailedAmounts } from './operations.repository.js';
import { recordChangeRequestAudit } from './audit.repository.js';
import { recordInternalEvent } from './events.repository.js';
import { FounderChangeRepository, isFounderChange } from './founder-change.repository.js';
import { ORGANIZATION_BUDGET_TOP_UP_COMMAND, ORGANIZATION_PROVISION_COMMAND } from './organizations.repository.js';
import { programRuleChanges, programs } from '../schema/programs.schema.js';
import { operations } from '../schema/operations.schema.js';
import { membershipLevels } from '../schema/membership.schema.js';
import {
  checkProgramTerms,
  describeExpiryMs,
  effectiveAtFor,
  expiryAtLeast,
  expiryMsFor,
  flagReasonsProblem,
} from '@octap/contracts';
import { addRuleChange, cancelScheduled, policyRotationInFlight, queuePolicyRotation } from './program-rule-changes.js';
import {
  applicationReady,
  organizationsOfOwners,
  requireNationalIdFree,
  requireTaxIdFree,
} from './onboarding-rules.js';
import { ekycConfigured } from '#infra/clients/ekyc/ekyc.client.js';
type Tx = Parameters<Parameters<DrizzleDb['transaction']>[0]>[0];
/** The idempotency key prefix of the worker command each program request queues on approval. */
const COMMAND_KEY_PREFIX: Partial<Record<string, string>> = {
  PROVISION_PROGRAM: 'program-provision-',
  BUDGET_TOP_UP: 'budget-top-up-',
  UPDATE_EARN_RATE: 'earn-rate-change-',
  // An expiry change rotates the policy as an earn-rate change does, under the same key.
  UPDATE_POINT_EXPIRY: 'earn-rate-change-',
};
/** The decision recorded on a top-up that applied without review, because it fit within the cap. */
export const WITHIN_CAP_REASON = 'Applied without review: within the budget cap';
/**
 * The decision recorded on an earn-rate or program rule change the Owner confirmed by typing the
 * organization's slug (OCT-407). Their risk is a slip, which the typed slug guards against; a cap
 * change needs an email code instead, and a founder change still waits for a System Admin.
 */
export const OWNER_CONFIRMED_REASON = 'Applied without review: confirmed by the Owner';
/**
 * The decision recorded on a budget cap change, up or down: the Owner proved it is them with a code
 * sent to their own sign-in email. The business sets its own budget, so no one reviews it; the code
 * guards against a taken-over session, which a typed slug does not.
 */
export const OWNER_VERIFIED_REASON = 'Applied without review: changed by the Owner after email verification';
type Organization = typeof organizations.$inferSelect;

/** What OctaP keeps to itself of a suspension it decided (OCT-439): why, in its words and as a code. */
const INTERNAL_FIELDS = ['internalReason', 'reasonCode', 'cancelReason'];

/** A request's payload as the organization's own team may read it: none of `INTERNAL_FIELDS`. */
function teamPayload(payload: unknown): unknown {
  if (!payload || typeof payload !== 'object' || !INTERNAL_FIELDS.some((field) => field in payload)) return payload;
  const rest = { ...(payload as Record<string, unknown>) };
  for (const field of INTERNAL_FIELDS) delete rest[field];
  return rest;
}
/**
 * A System Admin's `DEACTIVATE` (#19): why OctaP closes the organization, and whether at approval.
 * Archiving at once is only for the reasons that may suspend at once; any other closing gives the
 * members the same notice as an Owner's.
 */
function platformClosurePayload(payload: GovernanceProposal['payload'] | undefined) {
  const reasonCode = payload?.reasonCode;
  if (!(ORGANIZATION_SUSPENSION_REASONS as readonly unknown[]).includes(reasonCode))
    throw new ConsoleValidationError(`reasonCode must be one of ${ORGANIZATION_SUSPENSION_REASONS.join(', ')}`);
  if (payload?.immediate !== undefined && typeof payload.immediate !== 'boolean')
    throw new ConsoleValidationError('immediate must be true or false');
  const immediate = payload?.immediate === true;
  if (immediate && !(IMMEDIATE_SUSPENSION_REASONS as readonly unknown[]).includes(reasonCode))
    throw new ConsoleValidationError(
      `Only ${IMMEDIATE_SUSPENSION_REASONS.join(', ')} close at once; any other closing gives the members notice`,
    );
  return { reasonCode, immediate };
}

/**
 * Whether a `DEACTIVATE` closes at approval: a System Admin's with `immediate`, or one asked before
 * closings gave notice (neither an Owner's notice nor a reason code), which always closed at once.
 */
function closesImmediately(payload: unknown): boolean {
  const closing = (payload ?? {}) as { immediate?: unknown; noticeDays?: unknown; reasonCode?: unknown };
  return closing.immediate === true || (closing.noticeDays === undefined && closing.reasonCode === undefined);
}

function withoutClosureFields<T extends object | undefined>(payload: T) {
  if (!payload) return payload;
  const rest: Record<string, unknown> = { ...payload };
  delete rest.reasonCode;
  delete rest.immediate;
  return rest as T;
}

const reviewer = alias(systemUsers, 'reviewer');

/** The legal details an `UPDATE_IDENTITY` request was proposed against, to detect a stale approval. */
interface IdentitySnapshot extends IdentityState {
  nationalIdLast4: string | null;
}
/** What an `UPDATE_IDENTITY` request stores: the new values, never the CCCD itself. */
type IdentityPayload = Omit<IdentityChange, 'nationalId'> & {
  nationalIdLast4?: string;
  expected: IdentitySnapshot;
};

@Injectable()
export class GovernanceRepository {
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: DrizzleDb,
    private readonly access: ConsoleOrganizationsRepository,
    private readonly identityCipher: OrganizationIdentityCipher,
    private readonly founderChanges: FounderChangeRepository,
    private readonly verifications: OrganizationVerificationsRepository,
  ) {}
  private admin = requireSystemAdmin;
  private async identitySnapshot(tx: Tx, org: Organization): Promise<IdentitySnapshot> {
    const [details] = await tx
      .select({ last4: organizationIdentityDetails.nationalIdLast4 })
      .from(organizationIdentityDetails)
      .where(eq(organizationIdentityDetails.organizationId, org.id));
    return {
      organizationType: org.organizationType,
      legalName: org.legalName,
      taxId: org.taxId,
      representativeName: org.representativeName,
      nationalIdLast4: details?.last4 ?? null,
    };
  }
  /**
   * Checks an `UPDATE_IDENTITY` change against the organization's current details and returns the
   * payload to store. The caller holds the organization row FOR UPDATE, which serializes the
   * one-open-request check. The CCCD goes to `organization_change_request_secrets`, not the payload.
   */
  private async identityPayload(tx: Tx, org: Organization, change: IdentityChange): Promise<IdentityPayload> {
    const [open] = await tx
      .select({ id: organizationChangeRequests.id })
      .from(organizationChangeRequests)
      .where(
        and(
          eq(organizationChangeRequests.organizationId, org.id),
          eq(organizationChangeRequests.requestType, 'UPDATE_IDENTITY'),
          eq(organizationChangeRequests.status, 'PENDING'),
        ),
      );
    if (open) throw new ConsoleConflictError('This organization already has a legal details change waiting for review');
    if (change.organizationType && org.organizationType)
      throw new ConsoleValidationError('Organization type is already set');
    const expected = await this.identitySnapshot(tx, org);
    const problem = identityProblem(applyIdentityChange(expected, change), change.nationalId !== undefined);
    if (problem) throw new ConsoleValidationError(problem);
    const { nationalId, ...fields } = change;
    return { ...fields, ...(nationalId ? { nationalIdLast4: nationalId.slice(-4) } : {}), expected };
  }
  /**
   * Checks an `UPDATE_EARN_RATE` proposal against the organization's program and returns what the
   * request stores besides `earnBps`: the policy version it was proposed against. Since OCT-407 a new
   * one applies on submission; the open-request check still holds one proposed before that until a
   * System Admin decides it. The caller holds the organization row FOR UPDATE.
   */
  private async earnRatePayload(tx: Tx, orgId: string, earnBps: number, flagReasons: unknown) {
    const program = await this.changeableProgram(tx, orgId, 'EARN_RATE');
    if (program.earnBps === earnBps && !program.scheduled)
      throw new ConsoleValidationError('The earn rate is already this value');
    // The same bands as at set-up: a change never takes the % back where set-up could not. A warning
    // (above 10%, or above 50% at the top membership level) needs the Owner's reason, kept on the request.
    const [top] = await tx
      .select({ multiplierBps: max(membershipLevels.multiplierBps) })
      .from(membershipLevels)
      .where(eq(membershipLevels.organizationId, orgId));
    const check = checkProgramTerms({ earnBps, topLevelMultiplierBps: top?.multiplierBps ?? undefined });
    const problem = check.blocks[0]?.message ?? flagReasonsProblem(check.warnings, flagReasons);
    if (problem) throw new ConsoleValidationError(problem);
    const [open] = await tx
      .select({ id: organizationChangeRequests.id })
      .from(organizationChangeRequests)
      .where(
        and(
          eq(organizationChangeRequests.organizationId, orgId),
          eq(organizationChangeRequests.requestType, 'UPDATE_EARN_RATE'),
          eq(organizationChangeRequests.status, 'PENDING'),
        ),
      );
    if (open) throw new ConsoleConflictError('This organization already has an earn-rate change waiting for review');
    return { expectedPolicyVersion: program.policyVersion, previousEarnBps: program.earnBps };
  }
  /**
   * The organization's live program, for a change to its rules: refused without one. `scheduled` says whether a change of `change`'s kind is waiting for its date (sending the
   * value in force then only cancels it). The caller holds the organization row FOR UPDATE.
   */
  private async changeableProgram(
    tx: Tx,
    orgId: string,
    change: 'EARN_RATE' | 'POINT_VALUE' | 'POINT_EXPIRY' | 'NOTICE_PERIOD',
  ) {
    const program = await tx.query.programs.findFirst({ where: eq(programs.organizationId, orgId) });
    if (program?.status !== 'ACTIVE')
      throw new ConsoleConflictError('This organization has no active program to change');
    const [scheduled] = await tx
      .select({ id: programRuleChanges.id })
      .from(programRuleChanges)
      .where(
        and(
          eq(programRuleChanges.organizationId, orgId),
          eq(programRuleChanges.change, change),
          eq(programRuleChanges.status, 'SCHEDULED'),
        ),
      );
    return { ...program, scheduled: !!scheduled };
  }
  /** Checks an `UPDATE_POINT_VALUE` proposal against the program. */
  private async pointValuePayload(tx: Tx, orgId: string, pointValueVnd: number) {
    const problem = checkProgramTerms({ pointValueVnd }).blocks[0]?.message;
    if (problem) throw new ConsoleValidationError(problem);
    const program = await this.changeableProgram(tx, orgId, 'POINT_VALUE');
    if (program.pointValueVnd === pointValueVnd && !program.scheduled)
      throw new ConsoleValidationError('A point is already worth this much');
    return { previousPointValueVnd: program.pointValueVnd };
  }
  /** Checks an `UPDATE_NOTICE_PERIOD` proposal against the range and the program. */
  private async noticePeriodPayload(tx: Tx, orgId: string, noticeDays: number) {
    const problem = checkProgramTerms({ noticeDays }).blocks[0]?.message;
    if (problem) throw new ConsoleValidationError(problem);
    const program = await this.changeableProgram(tx, orgId, 'NOTICE_PERIOD');
    if (program.noticeDays === noticeDays && !program.scheduled)
      throw new ConsoleValidationError('The notice period is already this long');
    return { previousNoticeDays: program.noticeDays };
  }
  /** Checks an `UPDATE_POINT_EXPIRY` proposal against the bands and the program. */
  private async pointExpiryPayload(tx: Tx, orgId: string, expiryMonths: number | null, flagReasons: unknown) {
    const check = checkProgramTerms({ expiryMonths });
    const problem = check.blocks[0]?.message ?? flagReasonsProblem(check.warnings, flagReasons);
    if (problem) throw new ConsoleValidationError(problem);
    const program = await this.changeableProgram(tx, orgId, 'POINT_EXPIRY');
    if (program.expiryMs === expiryMsFor(expiryMonths) && !program.scheduled)
      throw new ConsoleValidationError('Points already expire this way');
    return { previousExpiryMs: program.expiryMs };
  }
  /**
   * Applies an Owner-confirmed change to the program's rules as a new version (`program_rule_changes`):
   * a change good for members at once, one that gives them less exactly the program's notice period
   * (`noticeDays`, as in force now) later; a date once announced never moves. It first cancels a change of the same kind still waiting, so
   * sending the value in force only cancels that one. An earn-rate or expiry change at once rotates the
   * on-chain policy, refused while another rotation is on its way.
   */
  private async applyRuleChange(
    tx: Tx,
    orgId: string,
    requestId: string,
    type: string,
    payload: {
      earnBps?: number;
      pointValueVnd?: number;
      expiryMonths?: number | null;
      noticeDays?: number;
      expectedPolicyVersion?: number;
    },
  ) {
    const now = new Date();
    const [program] = await tx.select().from(programs).where(eq(programs.organizationId, orgId)).for('update');
    if (program?.status !== 'ACTIVE')
      throw new ConsoleConflictError('This organization has no active program to change');
    const base = { organizationId: orgId, announcedAt: now, changeRequestId: requestId };
    const effectiveAt = (favourable: boolean) => effectiveAtFor(favourable, program.noticeDays, now);
    const rotate = async (change: 'EARN_RATE' | 'POINT_EXPIRY', value: { earnBps?: number; expiryMs?: number }) => {
      if (payload.expectedPolicyVersion !== undefined && program.policyVersion !== payload.expectedPolicyVersion)
        throw new ConsoleConflictError('The earn rate changed since this request was submitted');
      if (await policyRotationInFlight(tx, orgId))
        throw new ConsoleConflictError('Another rules change is still being applied or needs operator reconciliation');
      const row = await addRuleChange(tx, {
        ...base,
        change,
        ...value,
        favourable: true,
        effectiveAt: now,
        status: 'APPLYING',
      });
      // The worker holding the program admin key executes it; this process never signs.
      await queuePolicyRotation(tx, program, { ...value, changeRequestId: requestId, ruleChangeId: row.id });
    };
    switch (type) {
      case 'UPDATE_EARN_RATE': {
        await cancelScheduled(tx, orgId, 'EARN_RATE');
        const earnBps = payload.earnBps!;
        if (earnBps === program.earnBps) return;
        if (earnBps > program.earnBps) return rotate('EARN_RATE', { earnBps });
        await addRuleChange(tx, {
          ...base,
          change: 'EARN_RATE',
          earnBps,
          favourable: false,
          effectiveAt: effectiveAt(false),
          status: 'SCHEDULED',
        });
        return;
      }
      case 'UPDATE_POINT_EXPIRY': {
        await cancelScheduled(tx, orgId, 'POINT_EXPIRY');
        const expiryMs = expiryMsFor(payload.expiryMonths!);
        if (expiryMs === program.expiryMs) return;
        if (expiryAtLeast(payload.expiryMonths!, describeExpiryMs(program.expiryMs)))
          return rotate('POINT_EXPIRY', { expiryMs });
        await addRuleChange(tx, {
          ...base,
          change: 'POINT_EXPIRY',
          expiryMs,
          favourable: false,
          effectiveAt: effectiveAt(false),
          status: 'SCHEDULED',
        });
        return;
      }
      case 'UPDATE_POINT_VALUE': {
        await cancelScheduled(tx, orgId, 'POINT_VALUE');
        const pointValueVnd = payload.pointValueVnd!;
        if (pointValueVnd === program.pointValueVnd) return;
        const favourable = pointValueVnd > program.pointValueVnd;
        // No chain step: the point value is Core's alone.
        if (favourable) await tx.update(programs).set({ pointValueVnd }).where(eq(programs.id, program.id));
        await addRuleChange(tx, {
          ...base,
          change: 'POINT_VALUE',
          pointValueVnd,
          favourable,
          effectiveAt: effectiveAt(favourable),
          status: favourable ? 'APPLIED' : 'SCHEDULED',
        });
        return;
      }
      case 'UPDATE_NOTICE_PERIOD': {
        await cancelScheduled(tx, orgId, 'NOTICE_PERIOD');
        const noticeDays = payload.noticeDays!;
        if (noticeDays === program.noticeDays) return;
        // A shorter notice gives members less: it waits the notice in force, so no date can come earlier.
        const favourable = noticeDays > program.noticeDays;
        if (favourable) await tx.update(programs).set({ noticeDays }).where(eq(programs.id, program.id));
        await addRuleChange(tx, {
          ...base,
          change: 'NOTICE_PERIOD',
          noticeDays,
          favourable,
          effectiveAt: effectiveAt(favourable),
          status: favourable ? 'APPLIED' : 'SCHEDULED',
        });
        return;
      }
    }
  }
  /**
   * Refuses setting up a program for an organization that has one, has one being set up, or has a
   * set-up whose chain outcome is unknown and still needs an operator. Checked at proposal and again
   * at approval; the caller holds the organization row FOR UPDATE, which serializes both.
   */
  private async assertNoProgram(tx: Tx, orgId: string) {
    const program = await tx.query.programs.findFirst({ where: eq(programs.organizationId, orgId) });
    if (program) throw new ConsoleConflictError('This organization already has a loyalty program');
    const [inFlight] = await tx
      .select({ id: operations.id })
      .from(operations)
      .where(
        and(
          eq(operations.tenantId, orgId),
          eq(operations.commandType, ORGANIZATION_PROVISION_COMMAND),
          inArray(operations.status, ['PENDING', 'PROCESSING', 'UNKNOWN']),
        ),
      );
    if (inFlight)
      throw new ConsoleConflictError(
        'The program is still being set up or needs operator reconciliation; do not request another',
      );
  }
  /**
   * Checks a `PROVISION_PROGRAM` proposal: no program yet, and no other set-up waiting. One the
   * Owner sends now applies at once; a set-up sent before that change may still wait for a System Admin.
   */
  private async provisionPayload(tx: Tx, orgId: string) {
    await this.assertNoProgram(tx, orgId);
    const [open] = await tx
      .select({ id: organizationChangeRequests.id })
      .from(organizationChangeRequests)
      .where(
        and(
          eq(organizationChangeRequests.organizationId, orgId),
          eq(organizationChangeRequests.requestType, 'PROVISION_PROGRAM'),
          eq(organizationChangeRequests.status, 'PENDING'),
        ),
      );
    if (open) throw new ConsoleConflictError('This organization already has a program set-up waiting for review');
  }
  /** The organization's active program; a 409 saying what it was needed for when there is none. */
  private async activeProgram(tx: Tx, orgId: string, purpose: string) {
    const program = await tx.query.programs.findFirst({ where: eq(programs.organizationId, orgId) });
    if (program?.status !== 'ACTIVE')
      throw new ConsoleConflictError(`This organization has no active program ${purpose}`);
    return program;
  }
  /**
   * What the program is funded with or about to be: its initial budget plus every top-up that has
   * not FAILED, counting queued, running and UNKNOWN ones (which may have reached the chain). An earn
   * only moves points from remaining to issued, so this is issued + remaining, read without the chain.
   * Only a top-up raises it and only a cap change bounds it; both run under the organization row
   * lock, so the caller's read cannot go stale before it commits.
   */
  private async committedBudget(tx: Tx, program: { organizationId: string; totalBudget: number }) {
    return (
      Number(program.totalBudget) +
      (await sumUnfailedAmounts(tx, program.organizationId, ORGANIZATION_BUDGET_TOP_UP_COMMAND))
    );
  }
  /**
   * Queues a top-up for the worker holding the program admin key, if it keeps the program within its
   * approved cap; otherwise the Owner must raise the cap first (`PROGRAM_CAP_CHANGE`). The caller
   * holds the organization row FOR UPDATE.
   */
  private async queueTopUp(tx: Tx, orgId: string, requestId: string, amount: number) {
    const program = await this.activeProgram(tx, orgId, 'to top up');
    // No reviewer sees a top-up any more, so a second click or a retry after a lost response must not
    // fund the program twice: one runs at a time, and one that ended UNKNOWN waits for an operator,
    // as set-up and earn-rate changes do.
    const [inFlight] = await tx
      .select({ id: operations.id })
      .from(operations)
      .where(
        and(
          eq(operations.tenantId, orgId),
          eq(operations.commandType, ORGANIZATION_BUDGET_TOP_UP_COMMAND),
          inArray(operations.status, ['PENDING', 'PROCESSING', 'UNKNOWN']),
        ),
      );
    if (inFlight)
      throw new ConsoleConflictError('Another budget top-up is still being applied or needs operator reconciliation');
    const committed = await this.committedBudget(tx, program);
    if (committed + amount > program.budgetCap)
      throw new ConsoleConflictError(
        `This top-up would fund the program with ${committed + amount} points, above its budget cap of ` +
          `${program.budgetCap}; at most ${Math.max(0, program.budgetCap - committed)} more fit. Ask to raise the cap first.`,
      );
    // The worker holding the program admin key executes it; this process never signs.
    await acceptCommand(tx, {
      tenantId: orgId,
      idempotencyKey: `budget-top-up-${requestId}`,
      commandType: ORGANIZATION_BUDGET_TOP_UP_COMMAND,
      payload: { amount, changeRequestId: requestId },
    });
  }
  /**
   * Checks a `PROGRAM_CAP_CHANGE` proposal and returns what it stores besides `budgetCap`: the cap it
   * was proposed against. Up or down, with no bound, it applies on submission once the Owner's email
   * code checked out; never below what the program is already funded with. The caller holds the
   * organization row FOR UPDATE.
   */
  private async capChangePayload(tx: Tx, orgId: string, budgetCap: number) {
    const program = await this.activeProgram(tx, orgId, 'to change the budget cap of');
    if (program.budgetCap === budgetCap) throw new ConsoleValidationError('The budget cap is already this value');
    await this.assertCapCovers(tx, program, budgetCap, ConsoleValidationError);
    return { expectedBudgetCap: program.budgetCap };
  }
  /** A cap never goes below what the program is already funded with: nothing is taken back from the chain. */
  private async assertCapCovers(
    tx: Tx,
    program: { organizationId: string; totalBudget: number },
    budgetCap: number,
    Problem: typeof ConsoleValidationError | typeof ConsoleConflictError,
  ) {
    const committed = await this.committedBudget(tx, program);
    if (budgetCap < committed)
      throw new Problem(`The budget cap cannot go below the ${committed} points the program is already funded with`);
  }
  /**
   * Applies an approved `PROGRAM_CAP_CHANGE`: refused when the cap moved since the proposal, or when
   * top-ups since then funded the program past the new cap.
   */
  private async applyCapChange(tx: Tx, orgId: string, payload: { budgetCap?: number; expectedBudgetCap?: number }) {
    const program = await this.activeProgram(tx, orgId, 'to change the budget cap of');
    if (program.budgetCap !== payload.expectedBudgetCap)
      throw new ConsoleConflictError('The budget cap changed since this request was submitted');
    await this.assertCapCovers(tx, program, payload.budgetCap!, ConsoleConflictError);
    await tx.update(programs).set({ budgetCap: payload.budgetCap! }).where(eq(programs.id, program.id));
  }
  /** Queues an approved `PROVISION_PROGRAM` for the worker holding the program admin key. */
  private async queueProvision(
    tx: Tx,
    orgId: string,
    requestId: string,
    payload: {
      earnBps?: number;
      pointValueVnd?: number;
      expiryMonths?: number | null;
      expiryDays?: number;
      noticeDays?: number;
      totalBudget?: number;
      budgetCap?: number;
    },
  ) {
    await this.assertNoProgram(tx, orgId);
    // The worker holding the program admin key executes it; this process never signs.
    await acceptCommand(tx, {
      tenantId: orgId,
      idempotencyKey: `program-provision-${requestId}`,
      commandType: ORGANIZATION_PROVISION_COMMAND,
      payload: {
        earnBps: payload.earnBps,
        ...(payload.pointValueVnd !== undefined ? { pointValueVnd: payload.pointValueVnd } : {}),
        // `null` (never expires) is kept: only a missing `expiryMonths` falls back to `expiryDays`.
        ...(payload.expiryMonths !== undefined ? { expiryMonths: payload.expiryMonths } : {}),
        ...(payload.expiryDays !== undefined ? { expiryDays: payload.expiryDays } : {}),
        ...(payload.noticeDays !== undefined ? { noticeDays: payload.noticeDays } : {}),
        totalBudget: payload.totalBudget,
        ...(payload.budgetCap !== undefined ? { budgetCap: payload.budgetCap } : {}),
        changeRequestId: requestId,
      },
    });
  }
  /** Applies an approved `UPDATE_IDENTITY` request, refusing it if the details moved since submission. */
  private async applyIdentity(tx: Tx, org: Organization, requestId: string, payload: IdentityPayload) {
    const current = await this.identitySnapshot(tx, org);
    const expected = payload.expected;
    if (
      !expected ||
      (Object.keys(current) as (keyof IdentitySnapshot)[]).some((key) => current[key] !== (expected[key] ?? null))
    )
      throw new ConsoleConflictError('Organization details changed since submission');
    const change: IdentityChange = {
      ...(payload.legalName !== undefined ? { legalName: payload.legalName } : {}),
      ...(payload.taxId !== undefined ? { taxId: payload.taxId } : {}),
      ...(payload.representativeName !== undefined ? { representativeName: payload.representativeName } : {}),
      ...(payload.organizationType !== undefined ? { organizationType: payload.organizationType } : {}),
    };
    const nationalIdLast4 = payload.nationalIdLast4;
    if (change.organizationType && org.organizationType)
      throw new ConsoleConflictError('Organization type is already set');
    const [secret] = await tx
      .select()
      .from(organizationChangeRequestSecrets)
      .where(eq(organizationChangeRequestSecrets.changeRequestId, requestId));
    if (nationalIdLast4 && !secret) throw new ConsoleConflictError('Request is missing its CCCD; ask for a new one');
    const problem = identityProblem(applyIdentityChange(current, change), secret !== undefined);
    if (problem) throw new ConsoleConflictError(problem);
    // A new tax ID or CCCD may be one the same account already uses, never another account's.
    const nationalIdLookup = secret
      ? this.identityCipher.lookup(this.identityCipher.decrypt(secret.nationalIdEncrypted, org.id))
      : undefined;
    if (change.taxId || nationalIdLookup) {
      const { owners, own } = await organizationsOfOwners(tx, org.id);
      if (change.taxId) await requireTaxIdFree(tx, own, change.taxId);
      if (nationalIdLookup) await requireNationalIdFree(tx, own, owners, nationalIdLookup);
    }
    // eKYC checked a person against the representative and the CCCD: a new one must be checked again.
    const newPerson =
      secret !== undefined || change.representativeName !== undefined || change.organizationType !== undefined;
    if (Object.keys(change).length > 0 || newPerson)
      await tx
        .update(organizations)
        .set({
          ...change,
          ...(newPerson ? { verificationStatus: 'NOT_VERIFIED' as const, verifiedAt: null } : {}),
          updatedAt: new Date(),
        })
        .where(eq(organizations.id, org.id));
    if (secret) {
      // Encrypted with the organization id as associated data, so it moves here unchanged.
      const details = {
        nationalIdEncrypted: secret.nationalIdEncrypted,
        nationalIdLast4: secret.nationalIdLast4,
        nationalIdLookup: nationalIdLookup!,
        updatedAt: new Date(),
      };
      await tx
        .insert(organizationIdentityDetails)
        .values({ organizationId: org.id, ...details })
        .onConflictDoUpdate({ target: organizationIdentityDetails.organizationId, set: details });
    }
  }
  /**
   * `ownerVerified`: the caller already checked the Owner's email code (`SENSITIVE_CHANGE`, checked by the console guard), which a budget
   * cap change needs, and nothing else accepts.
   */
  async propose(
    actor: string,
    orgId: string,
    input: GovernanceProposal,
    platform: boolean,
    { ownerVerified = false }: { ownerVerified?: boolean } = {},
  ) {
    const action = async (tx: Tx) => {
      const [org] = await tx.select().from(organizations).where(eq(organizations.id, orgId)).for('update');
      if (!org) throw new ConsoleNotFoundError('Organization not found');
      // OctaP may close a suspended organization too (#19); everything else needs it active.
      const allowed =
        input.requestType === 'REINSTATE'
          ? org.status === 'SUSPENDED'
          : input.requestType === 'DEACTIVATE' && platform
            ? org.status === 'ACTIVE' || org.status === 'SUSPENDED'
            : org.status === 'ACTIVE';
      if (!allowed) throw new ConsoleConflictError('Organization status does not permit this request');
      if (input.requestType === 'REINSTATE' && !platform)
        throw new ConsoleAccessError('Only System Admin can propose reinstatement');
      // OctaP suspends and reinstates in one step, with notice and the team told (OCT-439): never
      // through a reviewed request, which would skip both and show the team why.
      if (platform && (input.requestType === 'SUSPEND' || input.requestType === 'REINSTATE'))
        throw new ConsoleValidationError(
          'Suspend or reinstate with POST /v1/platform/organizations/:id/suspend or /reinstate',
        );
      // A business closes itself (#19): any Owner asks, typing its slug, with the email code (the console
      // guard); approval then gives customers notice before it is archived. A System Admin's closing names
      // why, and archives at approval only for the reasons that may suspend at once.
      const closure = input.requestType === 'DEACTIVATE' && !platform;
      if (closure && input.confirmation !== org.slug)
        throw new ConsoleValidationError(
          "Closing the organization can't be undone: set confirmation to the organization's slug, typed exactly",
        );
      const platformClosure =
        input.requestType === 'DEACTIVATE' && platform ? platformClosurePayload(input.payload) : undefined;
      if (input.requestType === 'DEACTIVATE') {
        const [inPlay] = await tx
          .select({ id: organizationChangeRequests.id })
          .from(organizationChangeRequests)
          .where(
            or(
              and(
                eq(organizationChangeRequests.organizationId, orgId),
                eq(organizationChangeRequests.requestType, 'DEACTIVATE'),
                eq(organizationChangeRequests.status, 'PENDING'),
              ),
              scheduledClosures(eq(organizationChangeRequests.organizationId, orgId)),
            ),
          )
          .limit(1);
        if (inPlay) throw new ConsoleConflictError('Closing this organization is already requested');
      }
      const identity =
        input.requestType === 'UPDATE_IDENTITY' ? await this.identityPayload(tx, org, input.payload) : undefined;
      const earnRate =
        input.requestType === 'UPDATE_EARN_RATE'
          ? await this.earnRatePayload(tx, orgId, input.payload.earnBps!, input.payload.flagReasons)
          : undefined;
      if (input.requestType === 'PROVISION_PROGRAM') await this.provisionPayload(tx, orgId);
      const ruleChange =
        input.requestType === 'UPDATE_POINT_VALUE'
          ? await this.pointValuePayload(tx, orgId, input.payload.pointValueVnd!)
          : input.requestType === 'UPDATE_NOTICE_PERIOD'
            ? await this.noticePeriodPayload(tx, orgId, input.payload.noticeDays!)
            : input.requestType === 'UPDATE_POINT_EXPIRY'
              ? await this.pointExpiryPayload(tx, orgId, input.payload.expiryMonths!, input.payload.flagReasons)
              : undefined;
      const capChange =
        input.requestType === 'PROGRAM_CAP_CHANGE'
          ? await this.capChangePayload(tx, orgId, input.payload.budgetCap!)
          : undefined;
      // A top-up within the cap needs no decision. The program's set-up, an earn-rate or a rule change need
      // none either once the Owner typed the organization's slug (the merchant sets its own terms, within
      // the bands checked here), and a cap change, up or down, once their email code checked out.
      if (ownerVerified !== (capChange !== undefined))
        throw new ConsoleValidationError(
          ownerVerified
            ? 'A verification code is only for changing the budget cap'
            : 'Changing the budget cap needs the code sent to your sign-in email: ask for one and send it back first',
        );
      const ownerConfirmed =
        input.requestType === 'PROVISION_PROGRAM' ||
        input.requestType === 'UPDATE_EARN_RATE' ||
        ruleChange !== undefined;
      if (ownerConfirmed && input.confirmation !== org.slug)
        throw new ConsoleValidationError(
          "This change applies without review: set confirmation to the organization's slug, typed exactly",
        );
      const autoApproval =
        input.requestType === 'BUDGET_TOP_UP'
          ? WITHIN_CAP_REASON
          : ownerConfirmed
            ? OWNER_CONFIRMED_REASON
            : ownerVerified
              ? OWNER_VERIFIED_REASON
              : undefined;
      const payload = {
        // `reasonCode` and `immediate` are a System Admin's closing's alone (`platformClosure`).
        ...withoutClosureFields(identity ?? input.payload),
        ...earnRate,
        ...ruleChange,
        ...capChange,
        // What the notice would be as of asking; fixed again at approval, when it starts.
        ...(closure ? { noticeDays: await closureNoticeDays(tx, orgId) } : {}),
        ...platformClosure,
        expectedStatus: org.status,
        ...(input.requestType === 'UPDATE_PROFILE' ? { expectedName: org.name } : {}),
        requestedReason: input.reason,
      };
      const [row] = await tx
        .insert(organizationChangeRequests)
        .values({
          organizationId: orgId,
          requestedById: actor,
          requestType: input.requestType,
          payload,
          reason: autoApproval ?? input.reason,
          ...(autoApproval ? { status: 'APPROVED' as const, reviewedAt: new Date() } : {}),
        })
        .returning();
      if (identity && input.payload.nationalId)
        await tx.insert(organizationChangeRequestSecrets).values({
          changeRequestId: row.id,
          nationalIdEncrypted: this.identityCipher.encrypt(input.payload.nationalId, orgId),
          nationalIdLast4: input.payload.nationalId.slice(-4),
        });
      await recordChangeRequestAudit(tx, {
        organizationId: orgId,
        changeRequestId: row.id,
        requestType: input.requestType,
        outcome: 'proposed',
        reason: input.reason,
      });
      if (autoApproval) {
        // Each refuses, with nothing recorded, what the System Admin's approval would have refused: a
        // top-up past the cap, an earn-rate change while another is running or UNKNOWN.
        if (input.requestType === 'BUDGET_TOP_UP') await this.queueTopUp(tx, orgId, row.id, input.payload.amount!);
        else if (input.requestType === 'PROGRAM_CAP_CHANGE') await this.applyCapChange(tx, orgId, payload);
        else if (input.requestType === 'PROVISION_PROGRAM') await this.queueProvision(tx, orgId, row.id, payload);
        else await this.applyRuleChange(tx, orgId, row.id, input.requestType, payload);
        await recordChangeRequestAudit(tx, {
          organizationId: orgId,
          changeRequestId: row.id,
          requestType: input.requestType,
          outcome: 'approved',
          reason: autoApproval,
        });
      }
      return row;
    };
    return platform
      ? this.db.transaction(async (tx) => {
          await this.admin(tx, actor);
          return action(tx);
        })
      : this.access.withAccess(actor, orgId, true, action);
  }
  /**
   * The organization's own requests, newest first, for an active Owner or Business Developer, with the
   * worker command an approved program request queued. The proposer's reason is the request's reason
   * until a decision replaces it with the reviewer's (`payload.requestedReason` keeps the first).
   */
  listOwn(
    actor: string,
    orgId: string,
    query: { limit: number; cursor?: string; status?: string; requestType?: string },
  ): Promise<{ items: ConsoleChangeRequest[]; nextCursor: string | null }> {
    return this.access.withAccess(actor, orgId, false, async (tx) => {
      const after = query.cursor
        ? await tx.query.organizationChangeRequests.findFirst({
            where: and(
              eq(organizationChangeRequests.id, query.cursor),
              eq(organizationChangeRequests.organizationId, orgId),
            ),
          })
        : undefined;
      if (query.cursor && !after) throw new ConsoleValidationError('Invalid cursor');
      const rows = await tx
        .select()
        .from(organizationChangeRequests)
        .where(
          and(
            eq(organizationChangeRequests.organizationId, orgId),
            query.status ? eq(organizationChangeRequests.status, query.status as 'PENDING') : undefined,
            query.requestType
              ? eq(organizationChangeRequests.requestType, query.requestType as 'BUDGET_TOP_UP')
              : undefined,
            after
              ? or(
                  lt(organizationChangeRequests.createdAt, after.createdAt),
                  and(
                    eq(organizationChangeRequests.createdAt, after.createdAt),
                    lt(organizationChangeRequests.id, after.id),
                  ),
                )
              : undefined,
          ),
        )
        .orderBy(desc(organizationChangeRequests.createdAt), desc(organizationChangeRequests.id))
        .limit(query.limit + 1);
      const more = rows.length > query.limit;
      if (more) rows.pop();
      const keys = rows.flatMap((row) => {
        const prefix = COMMAND_KEY_PREFIX[row.requestType];
        return prefix ? [`${prefix}${row.id}`] : [];
      });
      const commands = keys.length
        ? await tx
            .select({
              idempotencyKey: operations.idempotencyKey,
              operationId: operations.id,
              status: operations.status,
              errorMessage: operations.errorMessage,
              updatedAt: operations.updatedAt,
            })
            .from(operations)
            .where(and(eq(operations.tenantId, orgId), inArray(operations.idempotencyKey, keys)))
        : [];
      const items = rows.map((row): ConsoleChangeRequest => {
        const payload = (row.payload ?? {}) as Record<string, unknown>;
        const command = commands.find((op) => op.idempotencyKey === `${COMMAND_KEY_PREFIX[row.requestType]}${row.id}`);
        return {
          id: row.id,
          requestType: row.requestType,
          status: row.status,
          payload: teamPayload(row.payload),
          requestedById: row.requestedById,
          requestReason:
            row.status === 'PENDING'
              ? row.reason
              : typeof payload.requestedReason === 'string'
                ? payload.requestedReason
                : null,
          reviewReason: row.status === 'PENDING' ? null : row.reason,
          reviewReasonCode:
            row.reviewReasonCode &&
            (CHANGE_REQUEST_REJECT_REASONS_SHOWN as readonly string[]).includes(row.reviewReasonCode)
              ? (row.reviewReasonCode as ChangeRequestRejectReason)
              : null,
          reviewedAt: row.reviewedAt?.toISOString() ?? null,
          appliedWithoutReview: row.status === 'APPROVED' && row.reviewedById === null,
          createdAt: row.createdAt.toISOString(),
          command: command
            ? {
                operationId: command.operationId,
                status: command.status as ChangeRequestCommand['status'],
                errorMessage: command.errorMessage,
                updatedAt: command.updatedAt.toISOString(),
              }
            : null,
        };
      });
      return { items, nextCursor: more ? rows.at(-1)!.id : null };
    });
  }
  list(actor: string, query: { status?: string; cursor?: string; limit: number; organizationId?: string }) {
    return this.db.transaction(async (tx) => {
      await this.admin(tx, actor);
      const rows = await tx
        .select({
          ...getTableColumns(organizationChangeRequests),
          organizationName: organizations.name,
          verificationStatus: organizations.verificationStatus,
          requesterEmail: systemUsers.email,
          reviewerEmail: reviewer.email,
        })
        .from(organizationChangeRequests)
        .leftJoin(organizations, eq(organizations.id, organizationChangeRequests.organizationId))
        .innerJoin(systemUsers, eq(systemUsers.id, organizationChangeRequests.requestedById))
        .leftJoin(reviewer, eq(reviewer.id, organizationChangeRequests.reviewedById))
        .where(
          and(
            query.status ? eq(organizationChangeRequests.status, query.status as 'PENDING') : undefined,
            query.cursor ? gt(organizationChangeRequests.id, query.cursor) : undefined,
            query.organizationId ? eq(organizationChangeRequests.organizationId, query.organizationId) : undefined,
            // A waiting application shows once eKYC passed; decided ones always do.
            ekycConfigured() ? or(ne(organizationChangeRequests.status, 'PENDING'), applicationReady) : undefined,
          ),
        )
        .orderBy(asc(organizationChangeRequests.id))
        .limit(query.limit + 1);
      const more = rows.length > query.limit;
      if (more) rows.pop();
      const items = await withInitialOwners(tx, rows);
      // Each application carries its own earlier rejections, whatever the page or list it is on.
      const prior = await priorRejectionsOf(
        tx,
        items.filter((row) => row.requestType === 'CREATE_ORGANIZATION').map((row) => row.id),
      );
      return {
        items: items.map((row) => (prior.has(row.id) ? { ...row, priorRejections: prior.get(row.id)! } : row)),
        nextCursor: more ? rows.at(-1)!.id : null,
      };
    });
  }
  async decide(
    actor: string,
    requestId: string,
    approve: boolean,
    reason: string,
    closureEmail: ComposeClosureEmail = null,
    /** A reject reason picked from `CHANGE_REQUEST_REJECT_REASONS`, kept beside the words the Owner reads. */
    picked?: { reasonCode: ChangeRequestRejectReason; note: string | null },
  ) {
    // CREATE_ORGANIZATION shares OCT-39's single atomic implementation, including slug release.
    const candidate = await this.db.query.organizationChangeRequests.findFirst({
      where: eq(organizationChangeRequests.id, requestId),
    });
    // Approving one whose identity check waits for a System Admin decides the check too.
    if (candidate?.requestType === 'CREATE_ORGANIZATION')
      return (
        (approve && (await this.verifications.approveApplicationInReview(actor, requestId, reason))) ||
        this.access.decide(actor, requestId, approve, reason)
      );
    // A founder change's files, deleted from the bucket once the decision is committed.
    const filesToDiscard: (string | null)[] = [];
    // A System Admin's immediate closing (#19): refunded and archived once this commits.
    let closeNow = false;
    const decided = await this.db.transaction(async (tx) => {
      await this.admin(tx, actor);
      const [request] = await tx
        .select()
        .from(organizationChangeRequests)
        .where(eq(organizationChangeRequests.id, requestId))
        .for('update');
      if (!request?.organizationId) throw new ConsoleNotFoundError('Request not found');
      if (request.status !== 'PENDING') throw new ConsoleConflictError('Request is already terminal');
      const [org] = await tx
        .select()
        .from(organizations)
        .where(eq(organizations.id, request.organizationId))
        .for('update');
      const payload = request.payload as {
        name?: string;
        targetUserId?: string;
        previousOwnerId?: string;
        expectedStatus?: string;
        expectedName?: string;
        amount?: number;
        earnBps?: number;
        pointValueVnd?: number;
        expiryMonths?: number | null;
        expiryDays?: number;
        noticeDays?: number;
        totalBudget?: number;
        expectedPolicyVersion?: number;
        budgetCap?: number;
        expectedBudgetCap?: number;
      };
      if (approve) {
        if (org.status !== payload.expectedStatus)
          throw new ConsoleConflictError('Organization changed since this request was submitted');
        switch (request.requestType) {
          case 'TRANSFER_OWNERSHIP':
            // A transfer of ownership asked for before founders existed can only be rejected; a founder
            // change applies once approved and the new founder passed eKYC.
            if (!isFounderChange(request.payload))
              throw new ConsoleConflictError(
                'Ownership is no longer transferred: an Owner makes a Business Developer another Owner instead. Reject this request.',
              );
            filesToDiscard.push(...(await this.founderChanges.decided(tx, request, true, new Date())));
            break;
          case 'DEACTIVATE': {
            // Closes after notice, counted from now and read now (a program's notice raised while the
            // request waited is the one members get); a System Admin's immediate closing at once. Either
            // way the worker ends the vouchers live now and refunds the copies bought with points held
            // now, then archives: keys revoked, webhooks off, what is pending cancelled.
            const immediate = closesImmediately(request.payload);
            closeNow = immediate;
            await scheduleClosure(
              tx,
              org,
              request.id,
              request.payload as Record<string, unknown>,
              immediate ? 0 : await closureNoticeDays(tx, org.id),
              new Date(),
              closureEmail,
            );
            break;
          }
          case 'SUSPEND':
          case 'REINSTATE':
            // A suspension OctaP scheduled would otherwise act later on a status this changed.
            await cancelScheduledSuspension(tx, org.id, `Superseded by an approved ${request.requestType} request`);
            await tx
              .update(organizations)
              .set({
                status: request.requestType === 'SUSPEND' ? 'SUSPENDED' : 'ACTIVE',
                updatedAt: new Date(),
              })
              .where(eq(organizations.id, org.id));
            // A closing in its notice pauses while suspended and moves later when reinstated (#19).
            if (request.requestType === 'SUSPEND') await pauseClosure(tx, org.id, new Date());
            else await resumeClosure(tx, org.id, new Date());
            break;
          case 'UPDATE_PROFILE':
            if (org.name !== payload.expectedName)
              throw new ConsoleConflictError('Organization name changed since submission');
            if (!payload.name || payload.name.trim().length < 2 || payload.name.length > 160)
              throw new ConsoleConflictError('Request has an invalid display name');
            await tx
              .update(organizations)
              .set({ name: payload.name.trim(), updatedAt: new Date() })
              .where(eq(organizations.id, org.id));
            break;
          // BUDGET_TOP_UP is never PENDING: it applies on submission or is refused (see `propose`).
          case 'PROGRAM_CAP_CHANGE':
            await this.applyCapChange(tx, org.id, payload);
            break;
          case 'UPDATE_EARN_RATE':
            await this.applyRuleChange(tx, org.id, request.id, request.requestType, payload);
            break;
          case 'PROVISION_PROGRAM':
            await this.queueProvision(tx, org.id, request.id, payload);
            break;
          case 'UPDATE_IDENTITY':
            await this.applyIdentity(tx, org, request.id, request.payload as IdentityPayload);
            break;
          default:
            throw new ConsoleConflictError('Unsupported request type');
        }
      }
      if (!approve && request.requestType === 'TRANSFER_OWNERSHIP' && isFounderChange(request.payload))
        filesToDiscard.push(...(await this.founderChanges.decided(tx, request, false, new Date())));
      // A decided request no longer needs its CCCD: approval has copied it, rejection discards it.
      await tx
        .delete(organizationChangeRequestSecrets)
        .where(eq(organizationChangeRequestSecrets.changeRequestId, request.id));
      await tx
        .update(organizationChangeRequests)
        .set({
          status: approve ? 'APPROVED' : 'REJECTED',
          reviewedById: actor,
          reviewedAt: new Date(),
          updatedAt: new Date(),
          reason,
          ...(picked ? { reviewReasonCode: picked.reasonCode, reviewNote: picked.note } : {}),
        })
        .where(eq(organizationChangeRequests.id, requestId));
      await recordChangeRequestAudit(tx, {
        organizationId: org.id,
        changeRequestId: request.id,
        requestType: request.requestType,
        outcome: approve ? 'approved' : 'rejected',
        reason,
      });
      // Tells the Owner how it ended (OCT-30): in-app only, never a webhook.
      await recordInternalEvent(tx, {
        organizationId: org.id,
        type: 'organization.change_request.decided',
        payload: {
          changeRequestId: request.id,
          requestType: request.requestType as GovernanceRequestType,
          outcome: approve ? 'APPROVED' : 'REJECTED',
          reason: reason || null,
        },
      });
      return { organizationId: org.id };
    });
    await this.founderChanges.discard(filesToDiscard);
    return { ...decided, closeNow: approve && closeNow };
  }
}
