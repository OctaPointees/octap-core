import { Inject, Injectable } from '@nestjs/common';
import { and, asc, count, desc, eq, gt, ilike, inArray, isNotNull, lt, min, or } from 'drizzle-orm';
import { describeExpiryMs, type ProgramChangeFailureOutcome, type ProgramTerms } from '@octap/contracts';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { organizationIdentityDetails, organizations } from '../schema/organizations.schema.js';
import { programs } from '../schema/programs.schema.js';
import { memberDisputes } from '../schema/disputes.schema.js';
import { systemUsers } from '../schema/auth.schema.js';
import { operations } from '../schema/operations.schema.js';
import { firstConfirmation } from './operations.repository.js';
import { recordEvent } from './events.repository.js';
import { parsePendingPointValue, pendingPointValueColumn, settleRuleChange } from './program-rule-changes.js';
import { ConsoleNotFoundError, requireSystemAdmin } from './console-access.js';
export const ORGANIZATION_PROVISION_COMMAND = 'ORGANIZATION_PROGRAM_PROVISION';
export const ORGANIZATION_BUDGET_TOP_UP_COMMAND = 'ORGANIZATION_BUDGET_TOP_UP';
/** An approved `UPDATE_EARN_RATE` request: rotates the program's active policy (OCT-341). */
export const ORGANIZATION_EARN_RATE_CHANGE_COMMAND = 'ORGANIZATION_EARN_RATE_CHANGE';
/** Every command the organization worker (program admin key) runs. */
export const ORGANIZATION_ADMIN_COMMANDS = [
  ORGANIZATION_PROVISION_COMMAND,
  ORGANIZATION_BUDGET_TOP_UP_COMMAND,
  ORGANIZATION_EARN_RATE_CHANGE_COMMAND,
];
type Tx = Parameters<Parameters<DrizzleDb['transaction']>[0]>[0];
type Operation = typeof operations.$inferSelect;
/** How an organization worker command ended: applied (SUBMITTED), refused before the chain, or unknown. */
export type AdminCommandOutcome = 'SUBMITTED' | ProgramChangeFailureOutcome;

/** A program row's terms as the console and the platform read them; null without a program. */
export function programTermsOf(
  program: {
    status: string;
    earnBps: number;
    pointValueVnd: number;
    noticeDays: number;
    expiryMs: number;
    totalBudget: number;
    budgetCap: number;
    policyVersion: number;
    pendingPointValue?: string | null;
  } | null,
): ProgramTerms | null {
  if (!program) return null;
  return {
    status: program.status,
    earnBps: program.earnBps,
    pointValueVnd: program.pointValueVnd,
    pendingPointValue: parsePendingPointValue(program.pendingPointValue ?? null),
    noticeDays: program.noticeDays,
    ...describeExpiryMs(program.expiryMs),
    initialBudget: program.totalBudget,
    budgetCap: program.budgetCap,
    policyVersion: program.policyVersion,
  };
}
/** Selected beside an organization through a left join on `programs`, so each may be null. */
const programFields = {
  programEarnBps: programs.earnBps,
  programPointValueVnd: programs.pointValueVnd,
  programNoticeDays: programs.noticeDays,
  programExpiryMs: programs.expiryMs,
  programTotalBudget: programs.totalBudget,
  programBudgetCap: programs.budgetCap,
  programPolicyVersion: programs.policyVersion,
  programPendingPointValue: pendingPointValueColumn,
};
interface ProgramColumns {
  programStatus: string | null;
  programEarnBps: number | null;
  programPointValueVnd: number | null;
  programNoticeDays: number | null;
  programExpiryMs: number | null;
  programTotalBudget: number | null;
  programBudgetCap: number | null;
  programPolicyVersion: number | null;
  programPendingPointValue: string | null;
}
function withProgram<T extends ProgramColumns>(row: T) {
  const {
    programEarnBps,
    programPointValueVnd,
    programNoticeDays,
    programExpiryMs,
    programTotalBudget,
    programBudgetCap,
    programPolicyVersion,
    programPendingPointValue,
    ...rest
  } = row;
  return {
    ...rest,
    program:
      row.programStatus === null
        ? null
        : programTermsOf({
            status: row.programStatus,
            earnBps: programEarnBps!,
            pointValueVnd: programPointValueVnd!,
            noticeDays: programNoticeDays!,
            expiryMs: programExpiryMs!,
            totalBudget: programTotalBudget!,
            budgetCap: programBudgetCap!,
            policyVersion: programPolicyVersion!,
            pendingPointValue: programPendingPointValue,
          }),
  };
}
const fields = {
  id: organizations.id,
  name: organizations.name,
  slug: organizations.slug,
  status: organizations.status,
  organizationType: organizations.organizationType,
  legalName: organizations.legalName,
  taxId: organizations.taxId,
  representativeName: organizations.representativeName,
  logoUrl: organizations.logoUrl,
  createdAt: organizations.createdAt,
  programStatus: programs.status,
  programControlId: programs.programControlId,
  ...programFields,
};
@Injectable()
export class OrganizationsRepository {
  constructor(@Inject(DRIZZLE_DB) private readonly db: DrizzleDb) {}
  private admin = requireSystemAdmin;
  private async progress(tx: Tx, ids: string[]) {
    if (!ids.length) return [];
    return tx
      .selectDistinctOn([operations.tenantId], {
        tenantId: operations.tenantId,
        operationId: operations.id,
        status: operations.status,
        errorMessage: operations.errorMessage,
        updatedAt: operations.updatedAt,
      })
      .from(operations)
      .where(and(inArray(operations.tenantId, ids), eq(operations.commandType, ORGANIZATION_PROVISION_COMMAND)))
      .orderBy(operations.tenantId, desc(operations.createdAt), desc(operations.id));
  }
  /** Each organization's open member disputes: how many, and the oldest one's filing time. */
  private async openDisputes(tx: Tx, ids: string[]) {
    const rows = ids.length
      ? await tx
          .select({
            organizationId: memberDisputes.organizationId,
            count: count(),
            oldest: min(memberDisputes.createdAt),
          })
          .from(memberDisputes)
          .where(and(inArray(memberDisputes.organizationId, ids), eq(memberDisputes.status, 'OPEN')))
          .groupBy(memberDisputes.organizationId)
      : [];
    const byOrganization = new Map(rows.map((row) => [row.organizationId, row]));
    return (id: string) => {
      const row = byOrganization.get(id);
      return {
        count: Number(row?.count ?? 0),
        oldestOpenedAt: row?.oldest ? new Date(row.oldest).toISOString() : null,
      };
    };
  }
  list(actor: string, query: { limit: number; cursor?: string; status?: string; q?: string }) {
    return this.db.transaction(async (tx) => {
      await this.admin(tx, actor);
      const pattern = query.q ? `%${query.q.replace(/[\\%_]/g, '\\$&')}%` : undefined;
      const rows = await tx
        .select(fields)
        .from(organizations)
        .leftJoin(programs, eq(programs.organizationId, organizations.id))
        .where(
          and(
            query.cursor ? gt(organizations.id, query.cursor) : undefined,
            query.status ? eq(organizations.status, query.status as 'ACTIVE') : undefined,
            pattern ? or(ilike(organizations.name, pattern), ilike(organizations.slug, pattern)) : undefined,
          ),
        )
        .orderBy(asc(organizations.id))
        .limit(query.limit + 1);
      const more = rows.length > query.limit;
      if (more) rows.pop();
      const ids = rows.map((row) => row.id);
      const progress = await this.progress(tx, ids);
      const disputesOf = await this.openDisputes(tx, ids);
      return {
        items: rows.map((row) => ({
          ...withProgram(row),
          provisioning: progress.find((job) => job.tenantId === row.id) ?? null,
          openDisputes: disputesOf(row.id),
        })),
        nextCursor: more ? rows.at(-1)!.id : null,
      };
    });
  }
  /**
   * The list's fields, and what the organization applied with, for a System Admin reviewing its
   * application: the website, terms page, description, a company's registered address, the last 4
   * digits of a household owner's CCCD (never the whole number) and the identity check's status.
   */
  detail(actor: string, orgId: string) {
    return this.db.transaction(async (tx) => {
      await this.admin(tx, actor);
      const [org] = await tx
        .select({
          ...fields,
          website: organizations.website,
          termsUrl: organizations.termsUrl,
          description: organizations.description,
          address: organizations.address,
          verificationStatus: organizations.verificationStatus,
          verifiedAt: organizations.verifiedAt,
          nationalIdLast4: organizationIdentityDetails.nationalIdLast4,
        })
        .from(organizations)
        .leftJoin(programs, eq(programs.organizationId, organizations.id))
        .leftJoin(organizationIdentityDetails, eq(organizationIdentityDetails.organizationId, organizations.id))
        .where(eq(organizations.id, orgId));
      if (!org) throw new ConsoleNotFoundError('Organization not found');
      return {
        ...withProgram(org),
        provisioning: (await this.progress(tx, [orgId]))[0] ?? null,
        openDisputes: (await this.openDisputes(tx, [orgId]))(orgId),
      };
    });
  }
  owners(actor: string, q: string) {
    return this.db.transaction(async (tx) => {
      await this.admin(tx, actor);
      const pattern = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
      return tx
        .select({ id: systemUsers.id, email: systemUsers.email, fullName: systemUsers.fullName })
        .from(systemUsers)
        .where(
          and(
            isNotNull(systemUsers.googleSubject),
            or(ilike(systemUsers.email, pattern), ilike(systemUsers.fullName, pattern)),
          ),
        )
        .orderBy(asc(systemUsers.email))
        .limit(25);
    });
  }
  /**
   * Settles an organization worker command and records the event that tells the Owner how their
   * approved request ended, in one transaction, so the status and the event never disagree. The
   * event reaches the console stream and the organization's webhooks. SUBMITTED and FAILED settle
   * a PROCESSING or UNKNOWN command (an operator may settle one by hand); UNKNOWN only a PROCESSING
   * one. A command already settled is left alone and sends nothing. `suiTxDigest` is the
   * transaction that applied it, kept as the ledger evidence of the change (OCT-328).
   */
  async settle(
    operation: Operation,
    outcome: AdminCommandOutcome,
    errorMessage: string | null = null,
    suiTxDigest?: string,
  ) {
    return this.db.transaction(async (tx) => {
      const [settled] = await tx
        .update(operations)
        .set({
          status: outcome,
          errorMessage,
          ...(suiTxDigest ? { suiTxDigest } : {}),
          ...(outcome === 'SUBMITTED' ? { confirmedAt: firstConfirmation } : {}),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(operations.id, operation.id),
            inArray(operations.commandType, ORGANIZATION_ADMIN_COMMANDS),
            inArray(operations.status, outcome === 'UNKNOWN' ? ['PROCESSING'] : ['PROCESSING', 'UNKNOWN']),
          ),
        )
        .returning();
      if (!settled) return false;
      await this.recordOutcome(tx, settled, outcome, errorMessage);
      return true;
    });
  }
  /**
   * Flips organization commands a worker claimed and then abandoned (PROCESSING for longer than
   * `olderThanMs`) to UNKNOWN, telling each Owner. Never retried: the chain may have applied them.
   */
  async recoverStale(olderThanMs: number): Promise<number> {
    const message =
      'The worker stopped while applying this change, which may have reached the chain. Operator reconciliation is required.';
    return this.db.transaction(async (tx) => {
      const stale = await tx
        .update(operations)
        .set({ status: 'UNKNOWN', errorMessage: message, updatedAt: new Date() })
        .where(
          and(
            eq(operations.status, 'PROCESSING'),
            inArray(operations.commandType, ORGANIZATION_ADMIN_COMMANDS),
            lt(operations.updatedAt, new Date(Date.now() - olderThanMs)),
          ),
        )
        .returning();
      for (const operation of stale) await this.recordOutcome(tx, operation, 'UNKNOWN', message);
      return stale.length;
    });
  }
  /** The event for `operation` ending in `outcome`, by command type. */
  private async recordOutcome(tx: Tx, operation: Operation, outcome: AdminCommandOutcome, message: string | null) {
    const payload = operation.payload as Record<string, unknown>;
    const organizationId = operation.tenantId;
    const changeRequestId = typeof payload.changeRequestId === 'string' ? payload.changeRequestId : null;
    const number = (key: string) => Number(payload[key]);
    const reason = message ?? 'The change was not applied.';
    switch (operation.commandType) {
      case ORGANIZATION_PROVISION_COMMAND:
        if (outcome === 'SUBMITTED') {
          // The expiry as the program was set up: an older console's days were counted in months.
          const [program] = await tx
            .select({ expiryMs: programs.expiryMs })
            .from(programs)
            .where(eq(programs.organizationId, organizationId));
          await recordEvent(
            tx,
            {
              organizationId,
              type: 'program.provisioned',
              payload: {
                changeRequestId,
                earnBps: number('earnBps'),
                pointValueVnd: payload.pointValueVnd === undefined ? 1 : number('pointValueVnd'),
                ...(program
                  ? describeExpiryMs(program.expiryMs)
                  : { expiryMonths: (payload.expiryMonths as number | null | undefined) ?? null, expiryDays: null }),
                initialBudget: number('totalBudget'),
              },
            },
            { audit: 'always' },
          );
        } else
          await recordEvent(
            tx,
            {
              organizationId,
              type: 'program.provision.failed',
              payload: { changeRequestId, outcome, reason },
            },
            { audit: 'always' },
          );
        return;
      case ORGANIZATION_BUDGET_TOP_UP_COMMAND:
        if (outcome === 'SUBMITTED')
          await recordEvent(
            tx,
            {
              organizationId,
              type: 'budget.topped_up',
              payload: { changeRequestId, amount: number('amount') },
            },
            { audit: 'always' },
          );
        else
          await recordEvent(
            tx,
            {
              organizationId,
              type: 'budget.top_up.failed',
              payload: { changeRequestId, amount: number('amount'), outcome, reason },
            },
            { audit: 'always' },
          );
        return;
      case ORGANIZATION_EARN_RATE_CHANGE_COMMAND:
        // The rules version it applies (expiry changes go through the same rotation).
        if (typeof payload.ruleChangeId === 'string') await settleRuleChange(tx, payload.ruleChangeId, outcome, reason);
        // An expiry change rotates the policy with the same rate: no earn-rate event for it.
        if (typeof payload.previousEarnBps === 'number' && payload.previousEarnBps === number('earnBps')) return;
        if (outcome === 'SUBMITTED')
          await recordEvent(
            tx,
            {
              organizationId,
              type: 'program.earn_rate.changed',
              payload: {
                changeRequestId,
                earnBps: number('earnBps'),
                previousEarnBps: typeof payload.previousEarnBps === 'number' ? payload.previousEarnBps : null,
                policyVersion: number('fromPolicyVersion') + 1,
              },
            },
            { audit: 'always' },
          );
        else
          await recordEvent(
            tx,
            {
              organizationId,
              type: 'program.earn_rate.failed',
              payload: { changeRequestId, earnBps: number('earnBps'), outcome, reason },
            },
            { audit: 'always' },
          );
        return;
    }
  }
  async active(orgId: string) {
    const org = await this.db.query.organizations.findFirst({
      where: eq(organizations.id, orgId),
      columns: { status: true },
    });
    return org?.status === 'ACTIVE';
  }
}
