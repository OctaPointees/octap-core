import { Inject, Injectable } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import type { BudgetWarningThreshold } from '@octap/contracts';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { programs } from '../schema/programs.schema.js';
import { recordEvent } from './events.repository.js';
import {
  applyDueRuleChanges,
  foldProgramRules,
  pendingPointValueOf,
  recordSetUp,
  ruleChangesOf,
} from './program-rule-changes.js';

@Injectable()
export class ProgramsRepository {
  constructor(@Inject(DRIZZLE_DB) private readonly db: DrizzleDb) {}

  /** `db` reads inside the caller's transaction, so it needs no second pooled connection. */
  async findByOrganization(organizationId: string, db: DrizzleDb = this.db) {
    return db.query.programs.findFirst({ where: eq(programs.organizationId, organizationId) });
  }

  /** The program's rules: version history, the one in force, and those waiting for their date. */
  async rulesOf(organizationId: string, db: DrizzleDb = this.db) {
    return foldProgramRules(await ruleChangesOf(db, organizationId));
  }

  /** The point-value decrease waiting for its date, if any. */
  pendingPointValue(organizationId: string, db: DrizzleDb = this.db) {
    return pendingPointValueOf(db, organizationId);
  }

  /** The organization worker's tick: applies the rule changes whose date has come. */
  applyDueRuleChanges(now = new Date()) {
    return applyDueRuleChanges(this.db, now);
  }

  listActive() {
    return this.db.query.programs.findMany({ where: eq(programs.status, 'ACTIVE') });
  }

  /**
   * Moves the reported threshold from `previous` to `next`, sending `budget.low` when it rises. The
   * conditional update makes one crossing send one event, however many workers check it.
   */
  async recordBudgetWarning(params: {
    programId: string;
    organizationId: string;
    previous: number;
    /** `0` is no threshold crossed. */
    next: BudgetWarningThreshold | 0;
    remaining: number;
    capacity: number;
  }) {
    await this.db.transaction(async (tx) => {
      const updated = await tx
        .update(programs)
        .set({ budgetWarningThreshold: params.next })
        .where(and(eq(programs.id, params.programId), eq(programs.budgetWarningThreshold, params.previous)))
        .returning({ id: programs.id });
      if (updated.length === 0 || params.next === 0 || params.next <= params.previous) return;
      await recordEvent(tx, {
        organizationId: params.organizationId,
        type: 'budget.low',
        payload: { threshold: params.next, remaining: params.remaining, capacity: params.capacity },
      });
    });
  }

  /**
   * Claims `organizationId` as a `PROVISIONING` row before any chain call. Throws a unique
   * violation on `programs_organization_id_idx` if the organization already has a row.
   */
  async reserve(params: {
    organizationId: string;
    policyVersion: number;
    earnBps: number;
    pointValueVnd: number;
    noticeDays: number;
    expiryMs: number;
    shardCount: number;
    totalBudget: number;
    budgetCap: number;
  }) {
    const [reserved] = await this.db.insert(programs).values(params).returning();
    return reserved;
  }

  async activate(
    id: string,
    chainIds: {
      programControlId: string;
      adminCapId: string;
      policyVersionId: string;
      issuerCapId: string;
      operationShardIds: string[];
      budgetShardIds: string[];
    },
  ) {
    // Live and version 1 of its rules together, so the rules read never misses the set-up.
    return this.db.transaction(async (tx) => {
      const [activated] = await tx
        .update(programs)
        .set({ ...chainIds, status: 'ACTIVE' })
        .where(eq(programs.id, id))
        .returning();
      if (activated) await recordSetUp(tx, activated);
      return activated;
    });
  }

  /**
   * Records a rotated policy (OCT-341) on the row, only while it still holds `fromPolicyVersion`:
   * the row tracks whichever policy is active on-chain now. Returns nothing when another rotation
   * got there first.
   */
  async updatePolicy(
    id: string,
    fromPolicyVersion: number,
    policy: { policyVersionId: string; policyVersion: number; earnBps: number; expiryMs?: number },
  ) {
    const [updated] = await this.db
      .update(programs)
      .set(policy)
      .where(and(eq(programs.id, id), eq(programs.policyVersion, fromPolicyVersion)))
      .returning();
    return updated;
  }

  async release(id: string) {
    await this.db.delete(programs).where(eq(programs.id, id));
  }
}
