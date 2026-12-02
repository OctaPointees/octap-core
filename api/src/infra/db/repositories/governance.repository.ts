import { Inject, Injectable } from '@nestjs/common';
import { alias } from 'drizzle-orm/pg-core';
import { and, asc, desc, eq, getTableColumns, gt, inArray, lt, or } from 'drizzle-orm';
import type {
  ChangeRequestCommand,
  ConsoleChangeRequest,
  GovernanceProposal,
  GovernanceRequestType,
} from '@octap/contracts';
import { slugProblem, slugProblemMessage } from '@octap/contracts';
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
import { acceptCommand } from './operations.repository.js';
import { recordAudit, recordChangeRequestAudit } from './audit.repository.js';
import { renameSlug, takenSlugs } from './organization-slugs.repository.js';
import { recordInternalEvent } from './events.repository.js';
import {
  ORGANIZATION_BUDGET_TOP_UP_COMMAND,
  ORGANIZATION_EARN_RATE_CHANGE_COMMAND,
  ORGANIZATION_PROVISION_COMMAND,
} from './organizations.repository.js';
import { programs } from '../schema/programs.schema.js';
import { operations } from '../schema/operations.schema.js';
type Tx = Parameters<Parameters<DrizzleDb['transaction']>[0]>[0];
/** The idempotency key prefix of the worker command each program request queues on approval. */
const COMMAND_KEY_PREFIX: Partial<Record<string, string>> = {
  PROVISION_PROGRAM: 'program-provision-',
  BUDGET_TOP_UP: 'budget-top-up-',
  UPDATE_EARN_RATE: 'earn-rate-change-',
};
type Organization = typeof organizations.$inferSelect;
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
   * request stores besides `earnBps`: the policy version it was proposed against, so an approval
   * after another rotation is refused rather than applied on top of it. The caller holds the
   * organization row FOR UPDATE, which serializes the one-open-request check.
   */
  private async earnRatePayload(tx: Tx, orgId: string, earnBps: number) {
    const program = await tx.query.programs.findFirst({ where: eq(programs.organizationId, orgId) });
    if (program?.status !== 'ACTIVE')
      throw new ConsoleConflictError('This organization has no active program to change the earn rate of');
    if (program.earnBps === earnBps) throw new ConsoleValidationError('The earn rate is already this value');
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
   * Queues an approved `UPDATE_EARN_RATE` for the worker holding the program admin key. Refused when
   * the program's policy moved since the proposal, or another earn-rate change has not finished
   * (or ended UNKNOWN and still needs an operator): two rotations must never race.
   */
  private async queueEarnRateChange(
    tx: Tx,
    orgId: string,
    requestId: string,
    payload: { earnBps?: number; expectedPolicyVersion?: number },
  ) {
    const program = await tx.query.programs.findFirst({ where: eq(programs.organizationId, orgId) });
    if (program?.status !== 'ACTIVE')
      throw new ConsoleConflictError('This organization has no active program to change the earn rate of');
    if (program.policyVersion !== payload.expectedPolicyVersion)
      throw new ConsoleConflictError('The earn rate changed since this request was submitted');
    const [inFlight] = await tx
      .select({ id: operations.id })
      .from(operations)
      .where(
        and(
          eq(operations.tenantId, orgId),
          eq(operations.commandType, ORGANIZATION_EARN_RATE_CHANGE_COMMAND),
          inArray(operations.status, ['PENDING', 'PROCESSING', 'UNKNOWN']),
        ),
      );
    if (inFlight)
      throw new ConsoleConflictError(
        'Another earn-rate change is still being applied or needs operator reconciliation',
      );
    // The worker holding the program admin key executes it; this process never signs.
    await acceptCommand(tx, {
      tenantId: orgId,
      idempotencyKey: `earn-rate-change-${requestId}`,
      commandType: ORGANIZATION_EARN_RATE_CHANGE_COMMAND,
      payload: {
        earnBps: payload.earnBps,
        fromPolicyVersion: program.policyVersion,
        previousEarnBps: program.earnBps,
        changeRequestId: requestId,
      },
    });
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
  /**
   * One top-up waits for review at a time, like every other program request, so two can't be
   * approved by accident. The caller holds the organization row FOR UPDATE.
   */
  private async assertNoPendingTopUp(tx: Tx, orgId: string) {
    const [open] = await tx
      .select({ id: organizationChangeRequests.id })
      .from(organizationChangeRequests)
      .where(
        and(
          eq(organizationChangeRequests.organizationId, orgId),
          eq(organizationChangeRequests.requestType, 'BUDGET_TOP_UP'),
          eq(organizationChangeRequests.status, 'PENDING'),
        ),
      );
    if (open) throw new ConsoleConflictError('This organization already has a budget top-up waiting for review');
  }
  /** Queues an approved `PROVISION_PROGRAM` for the worker holding the program admin key. */
  private async queueProvision(
    tx: Tx,
    orgId: string,
    requestId: string,
    payload: { earnBps?: number; expiryDays?: number; totalBudget?: number },
  ) {
    await this.assertNoProgram(tx, orgId);
    // The worker holding the program admin key executes it; this process never signs.
    await acceptCommand(tx, {
      tenantId: orgId,
      idempotencyKey: `program-provision-${requestId}`,
      commandType: ORGANIZATION_PROVISION_COMMAND,
      payload: {
        earnBps: payload.earnBps,
        expiryDays: payload.expiryDays,
        totalBudget: payload.totalBudget,
        changeRequestId: requestId,
      },
    });
  }
  /**
   * Checks an `UPDATE_SLUG` request (OCT-367): a different slug, free (an old slug still redirecting
   * for another organization is taken), and no other slug change waiting. Its rules were checked
   * already (`slugProblem`).
   */
  private async assertSlugChange(tx: Tx, org: Organization, slug: string) {
    if (slug === org.slug) throw new ConsoleValidationError('The organization already has that slug');
    if ((await takenSlugs(tx, [slug], org.id)).size)
      throw new ConsoleConflictError('That organization slug is already taken');
    const [open] = await tx
      .select({ id: organizationChangeRequests.id })
      .from(organizationChangeRequests)
      .where(
        and(
          eq(organizationChangeRequests.organizationId, org.id),
          eq(organizationChangeRequests.requestType, 'UPDATE_SLUG'),
          eq(organizationChangeRequests.status, 'PENDING'),
        ),
      );
    if (open) throw new ConsoleConflictError('This organization already has a slug change waiting for review');
  }
  /**
   * Applies an approved `UPDATE_SLUG` request: checks the slug again (rules, and that it's still free),
   * moves the organization to it and keeps the old one redirecting for 90 days, with an audit row.
   */
  private async applySlug(tx: Tx, org: Organization, requestId: string, slug: string) {
    const problem = slugProblem(slug);
    if (problem) throw new ConsoleConflictError(slugProblemMessage(problem));
    if (slug === org.slug) throw new ConsoleConflictError('The organization already has that slug');
    if ((await takenSlugs(tx, [slug], org.id)).size)
      throw new ConsoleConflictError(
        'That organization slug was taken since the request; reject it and ask for another',
      );
    const { redirectUntil } = await renameSlug(tx, { organizationId: org.id, oldSlug: org.slug, newSlug: slug });
    await recordAudit(tx, {
      organizationId: org.id,
      action: 'organization.slug_changed',
      targetType: 'organization',
      targetId: org.id,
      changes: { from: org.slug, to: slug, redirectUntil: redirectUntil.toISOString(), changeRequestId: requestId },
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
          ? await this.earnRatePayload(tx, orgId, input.payload.earnBps!)
          : undefined;
      if (input.requestType === 'PROVISION_PROGRAM') await this.provisionPayload(tx, orgId);
      if (input.requestType === 'BUDGET_TOP_UP') await this.assertNoPendingTopUp(tx, orgId);
      if (input.requestType === 'UPDATE_SLUG') await this.assertSlugChange(tx, org, input.payload.slug!);
      const payload = {
        ...(identity ?? input.payload),
        ...earnRate,
        expectedStatus: org.status,
        ...(input.requestType === 'UPDATE_PROFILE' ? { expectedName: org.name } : {}),
        ...(input.requestType === 'UPDATE_SLUG' ? { previousSlug: org.slug } : {}),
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
          reason: input.reason,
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
          payload: row.payload,
          requestedById: row.requestedById,
          requestReason:
            row.status === 'PENDING'
              ? row.reason
              : typeof payload.requestedReason === 'string'
                ? payload.requestedReason
                : null,
          reviewReason: row.status === 'PENDING' ? null : row.reason,
          reviewedAt: row.reviewedAt?.toISOString() ?? null,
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
        expiryDays?: number;
        totalBudget?: number;
        expectedPolicyVersion?: number;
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
          case 'BUDGET_TOP_UP': {
            const program = await tx.query.programs.findFirst({ where: eq(programs.organizationId, org.id) });
            if (program?.status !== 'ACTIVE')
              throw new ConsoleConflictError('This organization has no active program to top up');
            // The worker holding the program admin key executes it; this process never signs.
            await acceptCommand(tx, {
              tenantId: org.id,
              idempotencyKey: `budget-top-up-${request.id}`,
              commandType: ORGANIZATION_BUDGET_TOP_UP_COMMAND,
              payload: { amount: payload.amount, changeRequestId: request.id },
            });
            break;
          }
          case 'UPDATE_EARN_RATE':
            await this.queueEarnRateChange(tx, org.id, request.id, payload);
            break;
          case 'PROVISION_PROGRAM':
            await this.queueProvision(tx, org.id, request.id, payload);
            break;
          case 'UPDATE_IDENTITY':
            await this.applyIdentity(tx, org, request.id, request.payload as IdentityPayload);
            break;
          case 'UPDATE_SLUG':
            await this.applySlug(tx, org, request.id, (request.payload as { slug: string }).slug);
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
