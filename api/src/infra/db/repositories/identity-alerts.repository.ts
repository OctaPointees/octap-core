import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, count, desc, eq, gt, inArray, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import {
  CERTIFICATE_FILE_RETENTION_DAYS,
  type IdentityAccessReport,
  type IdentityDataAlert,
  type OpenItem,
} from '@octap/contracts';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { auditLog } from '../schema/audit.schema.js';
import { systemUsers } from '../schema/auth.schema.js';
import {
  identityDataAlerts,
  organizationRegistrationCertificates,
  organizationVerificationEvidence,
  organizations,
} from '../schema/organizations.schema.js';
import { ConsoleConflictError, ConsoleNotFoundError, requireSystemAdmin } from './console-access.js';
import { queueEmail, type NewOutboundEmail } from './outbound-emails.repository.js';

type Tx = DrizzleDb;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
/** A file still stored this long past its retention means the sweep has stopped. */
const OVERDUE_GRACE_MS = 2 * HOUR_MS;
// The first is a photo, the last a full CCCD; the others count as certificates (an authorized person's
// papers come with one).
const READ_ACTIONS = [
  'platform.verification_photo.read',
  'platform.registration_certificate.read',
  'platform.authorization_paper.read',
  'platform.national_id.read',
];
const NATIONAL_ID_READ = 'platform.national_id.read';
const REPORT_READS = 500;

/** Looks by one System Admin within an hour that raise `MANY_READS` (`IDENTITY_READS_ALERT_PER_HOUR`). */
export function readsPerHourAlert(): number {
  const value = Number(process.env.IDENTITY_READS_ALERT_PER_HOUR?.trim() || NaN);
  return Number.isInteger(value) && value >= 1 ? value : 30;
}

const resolver = alias(systemUsers, 'resolver');
const actor = alias(systemUsers, 'actor');

/**
 * Watching System Admins' looks at identity files (eKYC photos, registration certificates), which the
 * audit log records one by one: alerts for many looks in an hour or a look outside a review, who
 * looked at what, and files the retention sweep left behind.
 */
@Injectable()
export class IdentityAlertsRepository {
  private readonly logger = new Logger(IdentityAlertsRepository.name);

  constructor(@Inject(DRIZZLE_DB) private readonly db: DrizzleDb) {}

  /**
   * Called in the transaction of a look, after its audit row: raises `MANY_READS` when the System
   * Admin passed the hourly threshold (once an hour), and `READ_OUTSIDE_REVIEW` when the file is not
   * one a review needs now (once a day per organization). Each alert is also logged at warn level
   * with `[identity-alert]`, to find in the logs.
   */
  async noteRead(
    tx: Tx,
    look: { actorId: string; organizationId: string; file: 'photo' | 'certificate' | 'national_id'; inReview: boolean },
    now = new Date(),
  ): Promise<void> {
    const hourAgo = new Date(now.getTime() - HOUR_MS);
    const [{ reads }] = await tx
      .select({ reads: count() })
      .from(auditLog)
      .where(
        and(
          inArray(auditLog.action, READ_ACTIONS),
          eq(auditLog.actorId, look.actorId),
          gt(auditLog.occurredAt, hourAgo),
        ),
      );
    if (reads >= readsPerHourAlert()) {
      const [recent] = await tx
        .select({ id: identityDataAlerts.id })
        .from(identityDataAlerts)
        .where(
          and(
            eq(identityDataAlerts.kind, 'MANY_READS'),
            eq(identityDataAlerts.actorId, look.actorId),
            gt(identityDataAlerts.createdAt, hourAgo),
          ),
        )
        .limit(1);
      if (!recent) await this.raise(tx, 'MANY_READS', null, look.actorId, { reads, minutes: 60 }, now);
    }
    if (!look.inReview) {
      const [recent] = await tx
        .select({ id: identityDataAlerts.id })
        .from(identityDataAlerts)
        .where(
          and(
            eq(identityDataAlerts.kind, 'READ_OUTSIDE_REVIEW'),
            eq(identityDataAlerts.actorId, look.actorId),
            eq(identityDataAlerts.organizationId, look.organizationId),
            gt(identityDataAlerts.createdAt, new Date(now.getTime() - DAY_MS)),
          ),
        )
        .limit(1);
      if (!recent)
        await this.raise(tx, 'READ_OUTSIDE_REVIEW', look.organizationId, look.actorId, { file: look.file }, now);
    }
  }

  private async raise(
    tx: Tx,
    kind: 'MANY_READS' | 'READ_OUTSIDE_REVIEW',
    organizationId: string | null,
    actorId: string,
    detail: Record<string, unknown>,
    now: Date,
  ) {
    await tx.insert(identityDataAlerts).values({ kind, organizationId, actorId, detail, createdAt: now });
    this.logger.warn(
      `[identity-alert] ${kind} by system user ${actorId}${organizationId ? ` on organization ${organizationId}` : ''}`,
    );
  }

  /** Identity files past their retention still stored: the sweep should leave none. */
  async overdue(
    tx: Tx = this.db,
    now = new Date(),
  ): Promise<{ photos: number; certificates: number; since: Date | null }> {
    const cutoff = new Date(now.getTime() - OVERDUE_GRACE_MS);
    const [photos] = await tx
      .select({ count: count(), since: sql<Date | null>`min(${organizationVerificationEvidence.expiresAt})` })
      .from(organizationVerificationEvidence)
      .where(lt(organizationVerificationEvidence.expiresAt, cutoff));
    const c = organizationRegistrationCertificates;
    const decidedBefore = new Date(cutoff.getTime() - CERTIFICATE_FILE_RETENTION_DAYS * DAY_MS);
    // A replaced certificate's file goes when it is replaced: one still stored is overdue.
    const [certificates] = await tx
      .select({ count: count() })
      .from(c)
      .where(
        and(
          isNull(c.fileDeletedAt),
          or(isNotNull(c.fileEncrypted), isNotNull(c.fileKey)),
          or(
            and(inArray(c.status, ['ACCEPTED', 'REJECTED']), lt(c.decidedAt, decidedBefore)),
            and(eq(c.status, 'REPLACED'), lt(c.createdAt, cutoff)),
          ),
        ),
      );
    const since = photos.since ? new Date(photos.since) : certificates.count > 0 ? cutoff : null;
    return { photos: photos.count, certificates: certificates.count, since };
  }

  /** The open items for System Admins' notifications: open alerts, and overdue files (one item). */
  async openItems(tx: Tx, organizationId: string | null): Promise<OpenItem[]> {
    const rows = await tx
      .select({
        id: identityDataAlerts.id,
        kind: identityDataAlerts.kind,
        organizationId: identityDataAlerts.organizationId,
        createdAt: identityDataAlerts.createdAt,
        actorEmail: actor.email,
      })
      .from(identityDataAlerts)
      .leftJoin(actor, eq(actor.id, identityDataAlerts.actorId))
      .where(
        and(
          isNull(identityDataAlerts.resolvedAt),
          organizationId ? eq(identityDataAlerts.organizationId, organizationId) : undefined,
        ),
      );
    const items: OpenItem[] = rows.map((row) => ({
      kind: 'identityDataAlert',
      id: row.id,
      organizationId: row.organizationId,
      createdAt: row.createdAt.toISOString(),
      alertKind: row.kind,
      actorEmail: row.actorEmail,
    }));
    if (!organizationId) {
      const overdue = await this.overdue(tx);
      if (overdue.photos + overdue.certificates > 0)
        items.push({
          kind: 'identityRetentionOverdue',
          id: 'identity-retention',
          organizationId: null,
          createdAt: (overdue.since ?? new Date()).toISOString(),
          photos: overdue.photos,
          certificates: overdue.certificates,
        });
    }
    return items;
  }

  /** `GET /v1/platform/identity-access`: who looked at which identity files in the last `days` days. */
  async report(adminId: string, days: number, now = new Date()): Promise<IdentityAccessReport> {
    return this.db.transaction(async (tx) => {
      await requireSystemAdmin(tx, adminId);
      const from = new Date(now.getTime() - days * DAY_MS);
      const reads = await tx
        .select({
          at: auditLog.occurredAt,
          actorId: auditLog.actorId,
          actorEmail: actor.email,
          organizationId: auditLog.organizationId,
          organizationName: organizations.name,
          action: auditLog.action,
          changes: auditLog.changes,
        })
        .from(auditLog)
        .leftJoin(actor, eq(actor.id, auditLog.actorId))
        .leftJoin(organizations, eq(organizations.id, auditLog.organizationId))
        .where(and(inArray(auditLog.action, READ_ACTIONS), gt(auditLog.occurredAt, from)))
        .orderBy(desc(auditLog.occurredAt));
      const byActor = new Map<
        string,
        { actorEmail: string | null; photos: number; certificates: number; orgs: Set<string> }
      >();
      for (const read of reads) {
        const key = read.actorId ?? 'unknown';
        const entry = byActor.get(key) ?? { actorEmail: read.actorEmail, photos: 0, certificates: 0, orgs: new Set() };
        // A full CCCD counts with the eKYC photos.
        if (read.action === READ_ACTIONS[0] || read.action === NATIONAL_ID_READ) entry.photos += 1;
        else entry.certificates += 1;
        entry.orgs.add(read.organizationId);
        byActor.set(key, entry);
      }
      const alerts = await this.alerts(tx, from);
      return {
        from: from.toISOString(),
        to: now.toISOString(),
        byActor: [...byActor.values()]
          .map((entry) => ({
            actorEmail: entry.actorEmail,
            photos: entry.photos,
            certificates: entry.certificates,
            organizations: entry.orgs.size,
          }))
          .sort((a, b) => b.photos + b.certificates - (a.photos + a.certificates)),
        reads: reads.slice(0, REPORT_READS).map((read) => ({
          at: read.at.toISOString(),
          actorEmail: read.actorEmail,
          organizationId: read.organizationId,
          organizationName: read.organizationName,
          file:
            read.action === READ_ACTIONS[0]
              ? ('photo' as const)
              : read.action === NATIONAL_ID_READ
                ? ('national_id' as const)
                : ('certificate' as const),
          name:
            read.action === READ_ACTIONS[0]
              ? String((read.changes as { photo?: unknown } | null)?.photo ?? '') || null
              : null,
        })),
        openAlerts: alerts.filter((alert) => !alert.resolvedAt),
        resolvedAlerts: alerts.filter((alert) => alert.resolvedAt),
        overdue: await this.overdue(tx, now).then(({ photos, certificates }) => ({ photos, certificates })),
      };
    });
  }

  /** Open alerts, and those resolved since `from`, newest first. */
  private async alerts(tx: Tx, from: Date): Promise<IdentityDataAlert[]> {
    const rows = await tx
      .select({
        alert: identityDataAlerts,
        actorEmail: actor.email,
        resolverEmail: resolver.email,
        organizationName: organizations.name,
      })
      .from(identityDataAlerts)
      .leftJoin(actor, eq(actor.id, identityDataAlerts.actorId))
      .leftJoin(resolver, eq(resolver.id, identityDataAlerts.resolvedById))
      .leftJoin(organizations, eq(organizations.id, identityDataAlerts.organizationId))
      .where(or(isNull(identityDataAlerts.resolvedAt), gt(identityDataAlerts.resolvedAt, from)))
      .orderBy(desc(identityDataAlerts.createdAt));
    return rows.map(({ alert, actorEmail, resolverEmail, organizationName }) => ({
      id: alert.id,
      kind: alert.kind,
      organizationId: alert.organizationId,
      organizationName,
      actorEmail,
      detail: (alert.detail ?? {}) as Record<string, unknown>,
      createdAt: alert.createdAt.toISOString(),
      resolvedAt: alert.resolvedAt?.toISOString() ?? null,
      resolvedByEmail: resolverEmail,
      resolution: alert.resolution,
    }));
  }

  /** Alerts not emailed yet, oldest first, with who raised them and the organization's name. */
  async unemailed(limit = 50) {
    return this.db
      .select({
        id: identityDataAlerts.id,
        kind: identityDataAlerts.kind,
        detail: identityDataAlerts.detail,
        createdAt: identityDataAlerts.createdAt,
        actorEmail: actor.email,
        organizationName: organizations.name,
      })
      .from(identityDataAlerts)
      .leftJoin(actor, eq(actor.id, identityDataAlerts.actorId))
      .leftJoin(organizations, eq(organizations.id, identityDataAlerts.organizationId))
      .where(isNull(identityDataAlerts.emailedAt))
      .orderBy(identityDataAlerts.createdAt)
      .limit(limit);
  }

  /**
   * Queues `emails` and marks the alerts emailed, in one transaction: an alert is emailed once, or
   * not at all while queuing fails. Alerts already marked (another worker) are left, with no email.
   */
  async queueAlertEmails(alertIds: string[], emails: NewOutboundEmail[], now = new Date()): Promise<number> {
    return this.db.transaction(async (tx) => {
      const marked = await tx
        .update(identityDataAlerts)
        .set({ emailedAt: now })
        .where(and(inArray(identityDataAlerts.id, alertIds), isNull(identityDataAlerts.emailedAt)))
        .returning({ id: identityDataAlerts.id });
      if (marked.length !== alertIds.length) throw new ConsoleConflictError('Alerts were emailed already');
      for (const email of emails) await queueEmail(tx, email);
      return marked.length;
    });
  }

  /** Queues emails that mark nothing (the retention reminder). */
  async queueEmails(emails: NewOutboundEmail[]): Promise<void> {
    await this.db.transaction(async (tx) => {
      for (const email of emails) await queueEmail(tx, email);
    });
  }

  /** A System Admin closes an alert with what they found. */
  async resolve(adminId: string, alertId: string, resolution: string, now = new Date()): Promise<IdentityDataAlert> {
    return this.db.transaction(async (tx) => {
      await requireSystemAdmin(tx, adminId);
      const [alert] = await tx
        .select()
        .from(identityDataAlerts)
        .where(eq(identityDataAlerts.id, alertId))
        .for('update');
      if (!alert) throw new ConsoleNotFoundError('No such alert');
      if (alert.resolvedAt) throw new ConsoleConflictError('This alert is resolved already');
      await tx
        .update(identityDataAlerts)
        .set({ resolvedAt: now, resolvedById: adminId, resolution })
        .where(eq(identityDataAlerts.id, alertId));
      return (await this.alerts(tx, new Date(0))).find((item) => item.id === alertId)!;
    });
  }
}
