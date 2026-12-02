import { Inject, Injectable } from '@nestjs/common';
import { desc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import type { Announcement, AnnouncementSeverity, PlatformAnnouncementEventData } from '@octap/contracts';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { systemUsers } from '../schema/auth.schema.js';
import { organizationEvents } from '../schema/events.schema.js';
import { platformAnnouncements } from '../schema/notifications.schema.js';
import { organizations } from '../schema/organizations.schema.js';
import { recordAudit } from './audit.repository.js';

export interface NewAnnouncement {
  title: string;
  body: string | null;
  link: string | null;
  severity: AnnouncementSeverity;
  /** `'ALL'`: every organization active now. */
  targets: 'ALL' | string[];
  createdById: string;
}

/** Why an announcement wasn't sent. */
export type AnnouncementRefusal =
  | { refused: 'UNKNOWN_ORGANIZATIONS'; organizationIds: string[] }
  | { refused: 'INACTIVE_ORGANIZATIONS'; organizationIds: string[] }
  | { refused: 'NO_ACTIVE_ORGANIZATIONS' };

/** Where a page of the list starts: the last row of the previous one. */
export interface AnnouncementCursor {
  createdAt: Date;
  id: string;
}

type Row = typeof platformAnnouncements.$inferSelect & { sentByName: string | null };

const toAnnouncement = (row: Row): Announcement => ({
  id: row.id,
  title: row.title,
  body: row.body,
  link: row.link,
  severity: row.severity,
  allOrganizations: row.allOrganizations,
  targetCount: row.targetCount,
  sentBy: { id: row.createdById, name: row.sentByName },
  sentAt: row.createdAt.toISOString(),
});

/**
 * Platform announcements (OCT-396). Read and written as the connection owner: the table has no tenant
 * policy, and one announcement writes events into many organizations. Callers check that the user is
 * a System Admin first.
 */
@Injectable()
export class AnnouncementsRepository {
  constructor(@Inject(DRIZZLE_DB) private readonly db: DrizzleDb) {}

  /**
   * Sends an announcement: the record, then for each target organization a `platform.announcement`
   * event (in-app only, never a webhook) and an audit row, all in one transaction. Named
   * organizations must exist and be active; all of them, or none is sent.
   */
  async create(input: NewAnnouncement): Promise<Announcement | AnnouncementRefusal> {
    return this.db.transaction(async (tx) => {
      const targetIds = await this.resolveTargets(tx, input.targets);
      if (!Array.isArray(targetIds)) return targetIds;

      const [row] = await tx
        .insert(platformAnnouncements)
        .values({
          title: input.title,
          body: input.body,
          link: input.link,
          severity: input.severity,
          allOrganizations: input.targets === 'ALL',
          targetCount: targetIds.length,
          createdById: input.createdById,
        })
        .returning();

      const payload: PlatformAnnouncementEventData = {
        announcementId: row.id,
        title: row.title,
        body: row.body,
        link: row.link,
        severity: row.severity,
      };
      await tx
        .insert(organizationEvents)
        .values(targetIds.map((organizationId) => ({ organizationId, type: 'platform.announcement', payload })));
      for (const organizationId of targetIds)
        await recordAudit(tx, {
          organizationId,
          action: 'platform_announcement.sent',
          targetType: 'platform_announcement',
          targetId: row.id,
          changes: {
            title: row.title,
            severity: row.severity,
            allOrganizations: row.allOrganizations,
            targetCount: row.targetCount,
          },
        });

      const [sender] = await tx
        .select({ name: systemUsers.fullName })
        .from(systemUsers)
        .where(eq(systemUsers.id, input.createdById));
      return toAnnouncement({ ...row, sentByName: sender?.name ?? null });
    });
  }

  /** Sent announcements, newest first, `limit` per page, after `cursor`. */
  async list(cursor: AnnouncementCursor | null, limit: number): Promise<Announcement[]> {
    // To the millisecond, like the cursor (a JavaScript date): Postgres keeps microseconds, so a
    // cursor compared with the stored time would bring its own row back on the next page.
    const sentAt = sql`date_trunc('milliseconds', ${platformAnnouncements.createdAt})`;
    const where: SQL | undefined = cursor
      ? sql`(${sentAt}, ${platformAnnouncements.id}) < (${cursor.createdAt.toISOString()}::timestamptz, ${cursor.id}::uuid)`
      : undefined;
    const rows = await this.db
      .select({ announcement: platformAnnouncements, sentByName: systemUsers.fullName })
      .from(platformAnnouncements)
      .leftJoin(systemUsers, eq(systemUsers.id, platformAnnouncements.createdById))
      .where(where)
      .orderBy(desc(sentAt), desc(platformAnnouncements.id))
      .limit(limit);
    return rows.map(({ announcement, sentByName }) => toAnnouncement({ ...announcement, sentByName }));
  }

  private async resolveTargets(
    tx: DrizzleDb,
    targets: NewAnnouncement['targets'],
  ): Promise<string[] | AnnouncementRefusal> {
    if (targets === 'ALL') {
      const active = await tx
        .select({ id: organizations.id })
        .from(organizations)
        .where(eq(organizations.status, 'ACTIVE'));
      return active.length ? active.map((o) => o.id) : { refused: 'NO_ACTIVE_ORGANIZATIONS' };
    }
    const found = await tx
      .select({ id: organizations.id, status: organizations.status })
      .from(organizations)
      .where(inArray(organizations.id, targets));
    const byId = new Map(found.map((o) => [o.id, o.status]));
    const unknown = targets.filter((id) => !byId.has(id));
    if (unknown.length) return { refused: 'UNKNOWN_ORGANIZATIONS', organizationIds: unknown };
    const inactive = targets.filter((id) => byId.get(id) !== 'ACTIVE');
    if (inactive.length) return { refused: 'INACTIVE_ORGANIZATIONS', organizationIds: inactive };
    return targets;
  }
}
