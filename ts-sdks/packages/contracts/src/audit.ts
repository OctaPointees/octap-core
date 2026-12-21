import type { TransactionNow } from './loyalty.js';

/**
 * The organization's audit log (OCT-333): who did what, and when. Durable and append-only, written
 * in the transaction of each change. `GET /v1/console/organizations/{organizationId}/audit-log`:
 * the Owner reads every entry; a Business Developer reads only `api_key`, `webhook_endpoint`,
 * `webhook_delivery` and `sandbox` entries, and sees no staff email in an actor label (OCT-433).
 */

/** A console user, an API key, or OctaP itself (a worker, the chain indexer). */
/** `MEMBER`: a customer acting on their own membership, from the member portal (its id is the membership's). */
export type AuditActorType = 'USER' | 'CREDENTIAL' | 'SYSTEM' | 'MEMBER';

export interface AuditActorRef {
  type: AuditActorType;
  /** A user id or an API key id; null for SYSTEM. */
  id: string | null;
  /** The user's name, or the key's name and prefix, as they are now. Null for SYSTEM or a removed record. */
  label: string | null;
}

export interface AuditLogEntry {
  id: string;
  occurredAt: string;
  actor: AuditActorRef;
  /** `<target>.<verb>` (e.g. `api_key.revoked`, `member.blocked`) or an event type (`credits.earned`). */
  action: string;
  target: { type: string; id: string | null };
  /** The request's `X-Request-Id`, to match the request log and OctaP's own logs. */
  requestId: string | null;
  /** Field names and non-personal values only, e.g. `{ status: { from: 'ACTIVE', to: 'BLOCKED' } }`. */
  changes: Record<string, unknown> | null;
  /**
   * When the target is a points transaction (`loyalty_transaction`): how it stands now, read live
   * (the row above is what was recorded then and never changes). Null for any other target, or
   * one no longer found.
   */
  transactionNow: TransactionNow | null;
}

/**
 * Newest first. `limit` 1–100 (default 50), `cursor` from the last page's `nextCursor`. `action`
 * matches exactly, or every action under a prefix when it ends with `.` (`api_key.`). Times are
 * ISO 8601.
 */
export interface AuditLogQuery {
  limit?: number;
  cursor?: string;
  from?: string;
  to?: string;
  actorType?: AuditActorType;
  actorId?: string;
  action?: string;
  targetType?: string;
  targetId?: string;
}

export interface AuditLogPage {
  items: AuditLogEntry[];
  nextCursor: string | null;
}
