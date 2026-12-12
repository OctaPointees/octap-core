import { Inject, Injectable } from '@nestjs/common';
import { alias } from 'drizzle-orm/pg-core';
import { and, asc, desc, eq, getTableColumns, gt, inArray, lt, max, or } from 'drizzle-orm';
import type {
  ChangeRequestCommand,
  ConsoleChangeRequest,
  GovernanceProposal,
  GovernanceRequestType,
  OrganizationSuspensionReason,
} from '@octap/contracts';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import {
  organizationChangeRequests,
  organizationChangeRequestSecrets,
  organizationMemberships,
  systemUsers,
} from '../schema/auth.schema.js';
import { organizationIdentityDetails, organizations } from '../schema/organizations.schema.js';
import { OrganizationIdentityCipher } from '../organization-identity.cipher.js';
import {
  applyIdentityChange,
  identityProblem,
  type IdentityChange,
  type IdentityState,
} from '../organization-identity.rules.js';
import {
  ConsoleOrganizationsRepository,
  ConsoleAccessError,
  ConsoleConflictError,
  ConsoleNotFoundError,
  ConsoleValidationError,
} from './console-organizations.repository.js';
import { withInitialOwners, requireSystemAdmin } from './console-access.js';
import { acceptCommand, sumUnfailedAmounts } from './operations.repository.js';
import { recordChangeRequestAudit } from './audit.repository.js';
import { recordInternalEvent } from './events.repository.js';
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
type Tx = Parameters<Parameters<DrizzleDb['transaction']>[0]>[0];
/** The idempotency key prefix of the worker command each program request queues on approval. */
const COMMAND_KEY_PREFIX: Partial<Record<string, string>> = {
  PROVISION_PROGRAM: 'program-provision-',
  BUDGET_TOP_UP: 'budget-top-up-',
  UPDATE_EARN_RATE: 'earn-rate-change-',
  // An expiry change rotates the policy as an earn-rate change does, under the same key.
  UPDATE_POINT_EXPIRY: 'earn-rate-change-',
};
/** The decision recorded on a top-up that applied without review, because it fit within the approved cap. */
export const WITHIN_CAP_REASON = 'Applied without review: within the approved budget cap';
/**
 * The decision recorded on an earn-rate change or a cap decrease the Owner confirmed by typing the
 * organization's slug (OCT-407). Their risk is a slip, which the typed slug guards against; a cap
 * increase and an ownership transfer still wait for a System Admin.
 */
export const OWNER_CONFIRMED_REASON = 'Applied without review: confirmed by the Owner';
type Organization = typeof organizations.$inferSelect;

/**
 * What the organization reads as the reason of a suspension or reinstatement OctaP applied at once
 * (OCT-439) when the System Admin wrote no notice. The System Admin's own reason stays in the
 * payload's `internalReason`, which only the platform routes return.
 */
export const SUSPENDED_BY_OCTAP = 'Suspended by OctaP';
export const REINSTATED_BY_OCTAP = 'Reinstated by OctaP';

/** A request's payload as the organization's own team may read it: no `internalReason`. */
function teamPayload(payload: unknown): unknown {
  if (!payload || typeof payload !== 'object' || !('internalReason' in payload)) return payload;
  const rest = { ...(payload as Record<string, unknown>) };
  delete rest.internalReason;
  return rest;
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
  /** Checks a `PROVISION_PROGRAM` proposal: no program yet, and no other set-up waiting for review. */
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
        `This top-up would fund the program with ${committed + amount} points, above its approved cap of ` +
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
   * was proposed against, so an approval after another change is refused. An increase waits for
   * review, one at a time; a decrease applies on submission (OCT-407), but not while an increase
   * waits, which was proposed against the same cap. The caller holds the organization row FOR UPDATE.
   */
  private async capChangePayload(tx: Tx, orgId: string, budgetCap: number) {
    const program = await this.activeProgram(tx, orgId, 'to change the budget cap of');
    if (program.budgetCap === budgetCap) throw new ConsoleValidationError('The budget cap is already this value');
    await this.assertCapCovers(tx, program, budgetCap, ConsoleValidationError);
    const [open] = await tx
      .select({ id: organizationChangeRequests.id })
      .from(organizationChangeRequests)
      .where(
        and(
          eq(organizationChangeRequests.organizationId, orgId),
          eq(organizationChangeRequests.requestType, 'PROGRAM_CAP_CHANGE'),
          eq(organizationChangeRequests.status, 'PENDING'),
        ),
      );
    if (open) throw new ConsoleConflictError('This organization already has a budget cap change waiting for review');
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
    if (Object.keys(change).length > 0)
      await tx
        .update(organizations)
        .set({ ...change, updatedAt: new Date() })
        .where(eq(organizations.id, org.id));
    if (secret) {
      // Encrypted with the organization id as associated data, so it moves here unchanged.
      const details = {
        nationalIdEncrypted: secret.nationalIdEncrypted,
        nationalIdLast4: secret.nationalIdLast4,
        updatedAt: new Date(),
      };
      await tx
        .insert(organizationIdentityDetails)
        .values({ organizationId: org.id, ...details })
        .onConflictDoUpdate({ target: organizationIdentityDetails.organizationId, set: details });
    }
  }
  async propose(actor: string, orgId: string, input: GovernanceProposal, platform: boolean) {
    const action = async (tx: Tx) => {
      const [org] = await tx.select().from(organizations).where(eq(organizations.id, orgId)).for('update');
      if (!org) throw new ConsoleNotFoundError('Organization not found');
      if (input.requestType === 'REINSTATE' ? org.status !== 'SUSPENDED' : org.status !== 'ACTIVE')
        throw new ConsoleConflictError('Organization status does not permit this request');
      if (input.requestType === 'REINSTATE' && !platform)
        throw new ConsoleAccessError('Only System Admin can propose reinstatement');
      const owners = await tx
        .select()
        .from(organizationMemberships)
        .where(
          and(
            eq(organizationMemberships.organizationId, orgId),
            eq(organizationMemberships.role, 'OWNER'),
            eq(organizationMemberships.status, 'ACTIVE'),
          ),
        );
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
      // A top-up within the cap a System Admin already approved needs no second decision. An earn-rate
      // change or a cap decrease needs none either, once the Owner typed the organization's slug.
      const ownerConfirmed =
        input.requestType === 'UPDATE_EARN_RATE' ||
        ruleChange !== undefined ||
        (capChange !== undefined && input.payload.budgetCap! < capChange.expectedBudgetCap);
      if (ownerConfirmed && input.confirmation !== org.slug)
        throw new ConsoleValidationError(
          "This change applies without review: set confirmation to the organization's slug, typed exactly",
        );
      const autoApproval =
        input.requestType === 'BUDGET_TOP_UP' ? WITHIN_CAP_REASON : ownerConfirmed ? OWNER_CONFIRMED_REASON : undefined;
      const payload = {
        ...(identity ?? input.payload),
        ...earnRate,
        ...ruleChange,
        ...capChange,
        expectedStatus: org.status,
        ...(input.requestType === 'UPDATE_PROFILE' ? { expectedName: org.name } : {}),
        requestedReason: input.reason,
        ...(input.requestType === 'TRANSFER_OWNERSHIP' ? { previousOwnerId: owners[0]?.systemUserId } : {}),
      };
      if (input.requestType === 'TRANSFER_OWNERSHIP') {
        if (owners.length !== 1) throw new ConsoleConflictError('Transfer requires exactly one active Owner');
        const target = await this.target(tx, orgId, input.payload.targetUserId!);
        Object.assign(payload, { targetName: target.fullName, targetEmail: target.email });
      }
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
  private async target(tx: Tx, orgId: string, userId: string) {
    const [target] = await tx
      .select({
        role: organizationMemberships.role,
        status: organizationMemberships.status,
        subject: systemUsers.googleSubject,
        fullName: systemUsers.fullName,
        email: systemUsers.email,
      })
      .from(organizationMemberships)
      .innerJoin(systemUsers, eq(systemUsers.id, organizationMemberships.systemUserId))
      .where(and(eq(organizationMemberships.organizationId, orgId), eq(organizationMemberships.systemUserId, userId)));
    if (!target?.subject || target.role !== 'BUSINESS_DEVELOPER' || target.status !== 'ACTIVE')
      throw new ConsoleConflictError('New Owner must be an active Google-bound Developer in this organization');
    return target;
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
          ),
        )
        .orderBy(asc(organizationChangeRequests.id))
        .limit(query.limit + 1);
      const more = rows.length > query.limit;
      if (more) rows.pop();
      return { items: await withInitialOwners(tx, rows), nextCursor: more ? rows.at(-1)!.id : null };
    });
  }
  /**
   * OctaP suspends an organization on its own initiative, in one step (OCT-439): an unpaid license, a
   * broken rule, suspected fraud. Recorded as a SUSPEND request already approved by the System Admin
   * (proposed and approved audit rows), so it reads like every other status change. The team sees
   * `notice` (or "Suspended by OctaP"); the System Admin's `reason` stays in `internalReason`.
   */
  suspendNow(
    actor: string,
    orgId: string,
    input: { reasonCode: OrganizationSuspensionReason; reason: string; notice: string | null },
  ) {
    return this.applyNow(actor, orgId, 'SUSPEND', input.reason, input.notice ?? SUSPENDED_BY_OCTAP, {
      reasonCode: input.reasonCode,
      notice: input.notice,
    });
  }

  /** Lifts a suspension in one step, the same way. The team reads "Reinstated by OctaP". */
  reinstateNow(actor: string, orgId: string, reason: string) {
    return this.applyNow(actor, orgId, 'REINSTATE', reason, REINSTATED_BY_OCTAP, {});
  }

  private applyNow(
    actor: string,
    orgId: string,
    requestType: 'SUSPEND' | 'REINSTATE',
    internalReason: string,
    teamReason: string,
    details: Record<string, unknown>,
  ) {
    return this.db.transaction(async (tx) => {
      await this.admin(tx, actor);
      const [org] = await tx.select().from(organizations).where(eq(organizations.id, orgId)).for('update');
      if (!org) throw new ConsoleNotFoundError('Organization not found');
      const suspend = requestType === 'SUSPEND';
      if (org.status !== (suspend ? 'ACTIVE' : 'SUSPENDED'))
        throw new ConsoleConflictError(
          suspend ? 'Only an active organization can be suspended' : 'Only a suspended organization can be reinstated',
        );
      const now = new Date();
      const status = suspend ? ('SUSPENDED' as const) : ('ACTIVE' as const);
      const [row] = await tx
        .insert(organizationChangeRequests)
        .values({
          organizationId: orgId,
          requestedById: actor,
          requestType,
          payload: { ...details, expectedStatus: org.status, requestedReason: teamReason, internalReason },
          reason: teamReason,
          status: 'APPROVED',
          reviewedById: actor,
          reviewedAt: now,
        })
        .returning();
      await tx.update(organizations).set({ status, updatedAt: now }).where(eq(organizations.id, orgId));
      for (const outcome of ['proposed', 'approved'] as const)
        await recordChangeRequestAudit(tx, {
          organizationId: orgId,
          changeRequestId: row.id,
          requestType,
          outcome,
          reason: teamReason,
        });
      await recordInternalEvent(tx, {
        organizationId: orgId,
        type: 'organization.change_request.decided',
        payload: { changeRequestId: row.id, requestType, outcome: 'APPROVED', reason: teamReason },
      });
      return { organizationId: orgId, status, changeRequestId: row.id, changedAt: now.toISOString() };
    });
  }

  async decide(actor: string, requestId: string, approve: boolean, reason: string) {
    // CREATE_ORGANIZATION shares OCT-39's single atomic implementation, including slug release.
    const candidate = await this.db.query.organizationChangeRequests.findFirst({
      where: eq(organizationChangeRequests.id, requestId),
    });
    if (candidate?.requestType === 'CREATE_ORGANIZATION') return this.access.decide(actor, requestId, approve, reason);
    return this.db.transaction(async (tx) => {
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
          case 'TRANSFER_OWNERSHIP': {
            const owners = await tx
              .select()
              .from(organizationMemberships)
              .where(
                and(
                  eq(organizationMemberships.organizationId, org.id),
                  eq(organizationMemberships.role, 'OWNER'),
                  eq(organizationMemberships.status, 'ACTIVE'),
                ),
              )
              .for('update');
            if (owners.length !== 1 || owners[0].systemUserId !== payload.previousOwnerId)
              throw new ConsoleConflictError('Ownership changed since submission');
            await this.target(tx, org.id, payload.targetUserId!);
            await tx
              .update(organizationMemberships)
              .set({ role: 'BUSINESS_DEVELOPER', updatedAt: new Date() })
              .where(eq(organizationMemberships.id, owners[0].id));
            await tx
              .update(organizationMemberships)
              .set({ role: 'OWNER', updatedAt: new Date() })
              .where(
                and(
                  eq(organizationMemberships.organizationId, org.id),
                  eq(organizationMemberships.systemUserId, payload.targetUserId!),
                ),
              );
            break;
          }
          case 'SUSPEND':
          case 'REINSTATE':
          case 'DEACTIVATE':
            await tx
              .update(organizations)
              .set({
                status:
                  request.requestType === 'SUSPEND'
                    ? 'SUSPENDED'
                    : request.requestType === 'REINSTATE'
                      ? 'ACTIVE'
                      : 'ARCHIVED',
                updatedAt: new Date(),
              })
              .where(eq(organizations.id, org.id));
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
  }
}
