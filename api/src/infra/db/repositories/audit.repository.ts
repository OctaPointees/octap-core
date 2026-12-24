import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, gte, inArray, like, lt, sql, type SQL } from 'drizzle-orm';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { auditLog, platformAuditLog } from '../schema/audit.schema.js';
import { apiCredentials } from '../schema/organizations.schema.js';
import { systemUsers } from '../schema/auth.schema.js';
import { asOwnRole, withTenant } from '../rls.js';
import { teamLabel } from './team-label.js';
import { currentActor, currentMcpCall, currentRequestId, type AuditActor } from '#observability/request-context.js';

export type AuditEntry = typeof auditLog.$inferSelect;

export interface AuditRecord {
  organizationId: string;
  action: string;
  targetType: string;
  targetId?: string | null;
  changes?: Record<string, unknown> | null;
  /** Defaults to the current request's caller (`currentActor()`), `SYSTEM` outside a request. */
  actor?: AuditActor;
}

/**
 * Records one audit row on the caller's `tx`, so it commits or rolls back with the change it
 * describes (OCT-333). A function, not a repository method, for the same reason as `recordEvent`:
 * it must never open its own transaction. The actor and request id come from the request context
 * unless given. Call it under the organization's tenant context, or as the connection's own role.
 */
export async function recordAudit(tx: DrizzleDb, record: AuditRecord): Promise<void> {
  const actor = record.actor ?? currentActor();
  await markMcpCall(tx, record.organizationId, actor);
  await tx.insert(auditLog).values({
    organizationId: record.organizationId,
    actorType: actor.type,
    actorId: actor.id,
    action: record.action,
    targetType: record.targetType,
    targetId: record.targetId ?? null,
    requestId: currentRequestId() ?? null,
    changes: record.changes ?? null,
  });
}

/** The audit action that marks a request an MCP tool call made (OCT-437). */
/** What a System Admin did to the platform itself, with no organization behind it (`platform_audit_log`). */
export interface PlatformAuditRecord {
  action: string;
  targetType: string;
  targetId?: string | null;
  changes?: Record<string, unknown> | null;
  /** Defaults to the current request's caller (`currentActor()`), `SYSTEM` outside a request. */
  actor?: AuditActor;
}

/** Records a platform change on the change's own transaction, as `recordAudit` does for an organization's. */
export async function recordPlatformAudit(tx: DrizzleDb, record: PlatformAuditRecord): Promise<void> {
  const actor = record.actor ?? currentActor();
  await tx.insert(platformAuditLog).values({
    actorType: actor.type,
    actorId: actor.id,
    action: record.action,
    targetType: record.targetType,
    targetId: record.targetId ?? null,
    requestId: currentRequestId() ?? null,
    changes: record.changes ?? null,
  });
}

export const MCP_TOOL_CALL_ACTION = 'mcp.tool_call_made';

/** The transactions that already hold their request's `mcp.tool_call_made` row. */
const markedByMcp = new WeakSet<object>();

/**
 * In a request an MCP tool call makes (OCT-437), the first audited write of each transaction is
 * preceded by one `mcp.tool_call_made` row: the tool and the AI app, with the same actor and request
 * id as the rows it explains. It commits with them, and is sealed with them.
 */
async function markMcpCall(tx: DrizzleDb, organizationId: string, actor: AuditActor): Promise<void> {
  const mcp = currentMcpCall();
  if (!mcp || markedByMcp.has(tx)) return;
  markedByMcp.add(tx);
  await tx.insert(auditLog).values({
    organizationId,
    actorType: actor.type,
    actorId: actor.id,
    action: MCP_TOOL_CALL_ACTION,
    targetType: 'mcp_tool_call',
    targetId: mcp.callId,
    requestId: currentRequestId() ?? null,
    changes: { tool: mcp.tool, client: mcp.client },
  });
}

/**
 * Records a change request being proposed, approved, rejected or withdrawn (OCT-352), on the caller's `tx` like
 * every audited write. The actor is the caller: the proposer, or the System Admin who decided. The
 * row holds the type and the reason, never the payload (a legal-details request carries a CCCD).
 * The request itself, by `targetId`, has the rest.
 */
export async function recordChangeRequestAudit(
  tx: DrizzleDb,
  params: {
    organizationId: string;
    changeRequestId: string;
    requestType: string;
    outcome: 'proposed' | 'approved' | 'rejected' | 'withdrawn';
    reason: string | null;
    /** Defaults to the caller; `SYSTEM` when Core decided it (eKYC approved an application). */
    actor?: AuditActor;
  },
): Promise<void> {
  await recordAudit(tx, {
    ...(params.actor ? { actor: params.actor } : {}),
    organizationId: params.organizationId,
    action: `change_request.${params.outcome}`,
    targetType: 'change_request',
    targetId: params.changeRequestId,
    changes: { requestType: params.requestType, reason: params.reason },
  });
}

/**
 * Records that the current caller, a System Admin, read one of the organization's own records (its
 * audit log, request log, license history or license orders), so the organization sees in its audit log that OctaP looked (OCT-352).
 * `changes` says what was read (the view and filters), never the data itself.
 */
export async function recordPlatformRead(
  tx: DrizzleDb,
  organizationId: string,
  action:
    | 'platform.audit_log.read'
    | 'platform.request_log.read'
    | 'platform.notifications.read'
    | 'platform.license_history.read'
    | 'platform.license_orders.read'
    | 'platform.suspension_impact.read'
    | 'platform.verification.read'
    | 'platform.members.read'
    | 'platform.api_keys.read'
    | 'platform.trace.read'
    | 'platform.disputes.read',
  changes: Record<string, unknown>,
): Promise<void> {
  await recordAudit(tx, { organizationId, action, targetType: 'organization', targetId: organizationId, changes });
}

/**
 * What an outbox event is about, as an audit target: the record the change was made to. Every
 * event payload carries the id of that record. A program or budget change's result is about the
 * change request that asked for it.
 */
export function auditTargetOfEvent(
  type: string,
  payload: Record<string, unknown>,
): { type: string; id: string | null } {
  const id = (key: string) => (typeof payload[key] === 'string' ? (payload[key] as string) : null);
  if (type === 'credits.reversed') return { type: 'loyalty_transaction', id: id('reversalTransactionId') };
  if (type.startsWith('credits.')) return { type: 'loyalty_transaction', id: id('transactionId') };
  if (
    type === 'voucher.granted' ||
    type === 'voucher.redeemed' ||
    type === 'voucher.member_expired' ||
    type === 'voucher.member_expiring'
  )
    return { type: 'voucher_ownership', id: id('voucherOwnershipId') };
  if (type.startsWith('voucher.')) return { type: 'voucher', id: id('voucherId') };
  if (
    type === 'member.created' ||
    type === 'membership.level.changed' ||
    type === 'activity.unrecognised' ||
    type === 'member.dispute.opened' ||
    type === 'member.dispute.resolved' ||
    type === 'points.expiring'
  )
    return { type: 'member', id: id('organizationEndUserId') };
  if (type.startsWith('webhook.')) return { type: 'webhook_endpoint', id: id('endpointId') };
  if (type.startsWith('program.') || type.startsWith('budget.top') || type.startsWith('organization.'))
    return { type: 'change_request', id: id('changeRequestId') };
  return { type: 'organization', id: null };
}

/** Already validated by `AuditLogService`. `action` matches a prefix when it ends with `.`. */
export interface AuditQuery {
  from?: Date;
  to?: Date;
  actorType?: AuditActor['type'];
  actorId?: string;
  action?: string;
  targetType?: string;
  targetId?: string;
  /**
   * Leave out a user's email when they have no name: the label reads "Team member". A Business
   * Developer cannot read staff contact details, so their view sets this (OCT-433).
   */
  hideActorEmails?: boolean;
}

export type AuditRow = AuditEntry & { actorLabel: string | null };

/** The audit log's reads, under the organization's RLS context. */
@Injectable()
export class AuditRepository {
  constructor(@Inject(DRIZZLE_DB) private readonly db: DrizzleDb) {}

  /**
   * A console user proved, with a code from their sign-in email, that it is them: changes that need
   * one are allowed for a while (`console.email_code_verified`).
   */
  async recordEmailCodeVerified(organizationId: string, userId: string): Promise<void> {
    await withTenant(this.db, organizationId, (tx) =>
      recordAudit(tx, {
        organizationId,
        action: 'console.email_code_verified',
        targetType: 'system_user',
        targetId: userId,
      }),
    );
  }

  /**
   * Newest first. `cursor` is the last row's id, so it is opaque: `sequence` is shared by every
   * organization, and two cursors compared would tell how many actions others took in between.
   * `null` for a cursor outside this organization.
   */
  async page(tx: DrizzleDb, organizationId: string, query: AuditQuery, limit: number, cursor?: string) {
    return withTenant(tx, organizationId, async (db) => {
      const where = this.filters(organizationId, query);
      if (cursor !== undefined) {
        const [anchor] = await db
          .select({ id: auditLog.id })
          .from(auditLog)
          .where(and(eq(auditLog.organizationId, organizationId), eq(auditLog.id, cursor)));
        if (!anchor) return null;
      }
      const rows = await db
        .select()
        .from(auditLog)
        .where(
          and(
            where,
            cursor !== undefined
              ? lt(auditLog.sequence, sql`(select a.sequence from ${auditLog} a where a.id = ${cursor})`)
              : undefined,
          ),
        )
        .orderBy(desc(auditLog.sequence))
        .limit(limit + 1);
      const more = rows.length > limit;
      if (more) rows.pop();
      return {
        rows: await this.labelled(db, organizationId, rows, query.hideActorEmails),
        nextCursor: more ? rows.at(-1)!.id : null,
      };
    });
  }

  /**
   * The platform's own log (`platform_audit_log`), newest first, with the organization log's filters
   * (`actorId` reads what one System Admin did). On the caller's transaction, as the connection's own
   * role: no tenant policy reaches this table. `null` for a cursor that is not one of its rows.
   */
  async platformPage(tx: DrizzleDb, query: AuditQuery, limit: number, cursor?: string) {
    const t = platformAuditLog;
    if (cursor !== undefined) {
      const [anchor] = await tx.select({ id: t.id }).from(t).where(eq(t.id, cursor));
      if (!anchor) return null;
    }
    const rows = await tx
      .select()
      .from(t)
      .where(
        and(
          query.from ? gte(t.occurredAt, query.from) : undefined,
          query.to ? lt(t.occurredAt, query.to) : undefined,
          query.actorType ? eq(t.actorType, query.actorType) : undefined,
          query.actorId ? eq(t.actorId, query.actorId) : undefined,
          query.action
            ? query.action.endsWith('.')
              ? like(t.action, `${query.action.replace(/[\\%_]/g, (c) => `\\${c}`)}%`)
              : eq(t.action, query.action)
            : undefined,
          query.targetType ? eq(t.targetType, query.targetType) : undefined,
          query.targetId ? eq(t.targetId, query.targetId) : undefined,
          cursor !== undefined
            ? lt(t.sequence, sql`(select p.sequence from ${t} p where p.id = ${cursor})`)
            : undefined,
        ),
      )
      .orderBy(desc(t.sequence))
      .limit(limit + 1);
    const more = rows.length > limit;
    if (more) rows.pop();
    const userIds = [...new Set(rows.filter((row) => row.actorId).map((row) => row.actorId!))];
    const users = userIds.length
      ? await tx
          .select({ id: systemUsers.id, fullName: systemUsers.fullName, email: systemUsers.email })
          .from(systemUsers)
          .where(inArray(systemUsers.id, userIds))
      : [];
    const labels = new Map(users.map((user) => [user.id, user.fullName || user.email]));
    return {
      rows: rows.map((row) => ({ ...row, actorLabel: row.actorId ? (labels.get(row.actorId) ?? null) : null })),
      nextCursor: more ? rows.at(-1)!.id : null,
    };
  }

  /**
   * Resolves a display label for each actor at read time: a user's name or email, a key's name and
   * prefix. Only ids are stored, so the label reflects the source row as it is now.
   */
  private async labelled(
    db: DrizzleDb,
    organizationId: string,
    rows: AuditEntry[],
    hideEmails = false,
  ): Promise<AuditRow[]> {
    const ids = (type: AuditActor['type']) => [
      ...new Set(rows.filter((row) => row.actorType === type && row.actorId).map((row) => row.actorId!)),
    ];
    const userIds = ids('USER');
    const keyIds = ids('CREDENTIAL');
    // `system_users` has no tenant policy: read it as the connection's own role, ids from this page
    // only, on the caller's transaction. A second pool connection here would let concurrent reads
    // hold every connection while each waits for another.
    const users = userIds.length
      ? await asOwnRole(db, (own) =>
          own
            .select({ id: systemUsers.id, fullName: systemUsers.fullName, email: systemUsers.email })
            .from(systemUsers)
            .where(inArray(systemUsers.id, userIds)),
        )
      : [];
    const keys = keyIds.length
      ? await db
          .select({ id: apiCredentials.id, name: apiCredentials.name, keyPrefix: apiCredentials.keyPrefix })
          .from(apiCredentials)
          .where(and(eq(apiCredentials.organizationId, organizationId), inArray(apiCredentials.id, keyIds)))
      : [];
    const labels = new Map<string, string>([
      ...users.map((user): [string, string] => [user.id, hideEmails ? teamLabel(user) : user.fullName || user.email]),
      ...keys.map((key): [string, string] => [key.id, `${key.name} (${key.keyPrefix}…)`]),
    ]);
    // A member acting from the member portal: named by role only; the target is their membership.
    return rows.map((row) => ({
      ...row,
      actorLabel: row.actorType === 'MEMBER' ? 'Member' : row.actorId ? (labels.get(row.actorId) ?? null) : null,
    }));
  }

  private filters(organizationId: string, query: AuditQuery): SQL | undefined {
    return and(
      eq(auditLog.organizationId, organizationId),
      query.from ? gte(auditLog.occurredAt, query.from) : undefined,
      query.to ? lt(auditLog.occurredAt, query.to) : undefined,
      query.actorType ? eq(auditLog.actorType, query.actorType) : undefined,
      query.actorId ? eq(auditLog.actorId, query.actorId) : undefined,
      query.action
        ? query.action.endsWith('.')
          ? like(auditLog.action, `${query.action.replace(/[\\%_]/g, (c) => `\\${c}`)}%`)
          : eq(auditLog.action, query.action)
        : undefined,
      query.targetType ? eq(auditLog.targetType, query.targetType) : undefined,
      query.targetId ? eq(auditLog.targetId, query.targetId) : undefined,
    );
  }
}
