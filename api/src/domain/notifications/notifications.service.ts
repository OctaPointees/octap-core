import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import {
  NOTIFICATION_RULES,
  NOTIFICATION_SEVERITIES,
  NOTIFICATION_UNREAD_CAP,
  notificationRuleOf,
  type Notification,
  type NotificationPage,
  type NotificationReadMark,
  type NotificationSeverity,
  type NotificationSummary,
  type OpenItem,
  type OpenItemCounts,
  type OpenItemList,
  type OrganizationEventType,
  type PlatformNotificationSummary,
  type PlatformOpenItemGroup,
  type PlatformOpenItemList,
} from '@octap/contracts';
import { recordPlatformRead } from '#infra/db/repositories/audit.repository.js';
import { ConsoleAccessError, ConsoleNotFoundError } from '#infra/db/repositories/console-access.js';
import { ConsoleOrganizationsRepository } from '#infra/db/repositories/console-organizations.repository.js';
import { IdentityAlertsRepository } from '#infra/db/repositories/identity-alerts.repository.js';
import { LicensesRepository } from '#infra/db/repositories/licenses.repository.js';
import { isClosing } from '#infra/db/repositories/license-enforcement.js';
import { graceEndsAt, licenseState } from '#infra/db/repositories/license-period.js';
import {
  NotificationsRepository,
  type FeedRow,
  type FeedTypes,
  type ReadMark,
} from '#infra/db/repositories/notifications.repository.js';
import type { DrizzleDb } from '#infra/db/postgres.provider.js';

type Role = 'OWNER' | 'BUSINESS_DEVELOPER';
type Query = Record<string, unknown>;
/** How a feed rates a row: its severity, or `null` to leave it out. */
type Rate = (row: FeedRow) => NotificationSeverity | null;

const DEFAULT_LIMIT = 30;
const MAX_LIMIT = 100;
/** Reads one feed page takes at most, when rows it leaves out leave the page short. */
const MAX_READS_PER_PAGE = 5;
/** Unread platform rows looked at, before leaving some out: enough to count up to the cap. */
const PLATFORM_UNREAD_SCAN = 500;
const TOP_ORGANIZATIONS = 20;
/** Events before the start looked at to tell whether the `earlier` view has anything. */
const EARLIER_PROBE = 50;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FEED_KEYS = ['beforeSequence', 'limit', 'earlier'];
const PLATFORM_FEED_KEYS = [...FEED_KEYS, 'organizationId', 'severity'];
const CONSOLE_DENIED =
  'Only an active Owner or Business Developer of an active organization can read its notifications';

const RULES = Object.entries(NOTIFICATION_RULES) as [
  OrganizationEventType,
  (typeof NOTIFICATION_RULES)[OrganizationEventType],
][];

/** The event types the console shows `role`, and how they group. */
function consoleFeed(role: Role): FeedTypes {
  const shown = RULES.filter(([, rule]) => rule?.console && (role === 'OWNER' || rule.console.audience === 'MEMBER'));
  return feedTypes(shown);
}

/** The event types the platform portal shows. */
const PLATFORM_FEED: FeedTypes = feedTypes(RULES.filter(([, rule]) => rule?.platform));

function feedTypes(shown: typeof RULES): FeedTypes {
  return {
    types: shown.map(([type]) => type),
    groupBy: shown.flatMap(([type, rule]) => (rule?.groupBy ? [{ type, field: rule.groupBy }] : [])),
  };
}

const rateForConsole: Rate = (row) => {
  const rule = notificationRuleOf(row.type)?.console;
  return rule ? rule.severity(row.payload as never) : null;
};

const rateForPlatform =
  (only?: NotificationSeverity): Rate =>
  (row) => {
    const severity = notificationRuleOf(row.type)?.platform?.severity(row.payload as never) ?? null;
    return severity && (!only || severity === only) ? severity : null;
  };

/**
 * In-app notifications (OCT-30), read from the business console and the platform portal.
 *
 * Console: an active Owner or Business Developer of the organization. Each sees what their role can
 * act on (`NotificationRule.console.audience`); a Business Developer sees no billing, budget or
 * program-terms notification, and among open items only vouchers whose publish failed.
 *
 * Platform: a System Admin, across organizations or narrowed to one. Reading one organization's feed
 * is recorded in its audit log (`platform.notifications.read`), like its other records (OCT-352);
 * summaries and open items, which are counts and pending work, are not.
 */
@Injectable()
export class NotificationsService {
  constructor(
    private readonly organizations: ConsoleOrganizationsRepository,
    private readonly notifications: NotificationsRepository,
    private readonly licenses: LicensesRepository,
    private readonly identityAlerts: IdentityAlertsRepository,
  ) {}

  // Console

  async consoleSummary(userId: string, organizationId: string): Promise<NotificationSummary> {
    return this.asMember(userId, organizationId, async (tx, role) => {
      const mark = await this.notifications.readMark(tx, userId, organizationId);
      const unread = await this.notifications.unread(
        tx,
        organizationId,
        consoleFeed(role),
        mark.lastReadSequence,
        NOTIFICATION_UNREAD_CAP,
      );
      const items = await this.consoleOpenItemsIn(tx, organizationId, userId, role);
      return { unread: unread.length, openItems: counts(items), lastReadSequence: mark.lastReadSequence };
    });
  }

  async consoleFeed(userId: string, organizationId: string, input: Query): Promise<NotificationPage> {
    const query = parseFeedQuery(input, FEED_KEYS);
    return this.asMember(userId, organizationId, async (tx, role) => {
      const mark = await this.notifications.readMark(tx, userId, organizationId);
      return this.feedPage(tx, organizationId, consoleFeed(role), rateForConsole, mark, query);
    });
  }

  async consoleOpenItems(userId: string, organizationId: string): Promise<OpenItemList> {
    return this.asMember(userId, organizationId, async (tx, role) => ({
      items: await this.consoleOpenItemsIn(tx, organizationId, userId, role),
    }));
  }

  async consoleMarkRead(userId: string, organizationId: string, body: unknown): Promise<NotificationReadMark> {
    const upToSequence = parseMarkRead(body);
    try {
      return await this.organizations.withDeveloperAccess(userId, organizationId, async (tx) => ({
        lastReadSequence: await this.notifications.markRead(tx, userId, organizationId, upToSequence),
      }));
    } catch (error) {
      if (error instanceof ConsoleAccessError) throw new ForbiddenException(CONSOLE_DENIED);
      throw error;
    }
  }

  // Platform

  async platformSummary(userId: string): Promise<PlatformNotificationSummary> {
    return this.asAdmin(userId, null, async (tx) => {
      const mark = await this.notifications.readMark(tx, userId, null);
      const rate = rateForPlatform();
      const unread = (
        await this.notifications.unread(tx, null, PLATFORM_FEED, mark.lastReadSequence, PLATFORM_UNREAD_SCAN)
      ).filter((row) => rate(row) !== null);
      const groups = await this.platformGroups(tx, null);
      return {
        unread: Math.min(unread.length, NOTIFICATION_UNREAD_CAP),
        openItems: counts(groups.flatMap((group) => group.items)),
        lastReadSequence: mark.lastReadSequence,
        organizations: groups.slice(0, TOP_ORGANIZATIONS).map((group) => ({
          organizationId: group.organizationId,
          organizationName: group.organizationName,
          openItems: group.items.length,
        })),
      };
    });
  }

  async platformFeed(userId: string, input: Query): Promise<NotificationPage> {
    const query = parseFeedQuery(input, PLATFORM_FEED_KEYS);
    const organizationId = parseOrganizationId(input.organizationId);
    const severity = parseSeverity(input.severity);
    return this.asAdmin(userId, organizationId, async (tx) => {
      const mark = await this.notifications.readMark(tx, userId, null);
      const result = await this.feedPage(tx, organizationId, PLATFORM_FEED, rateForPlatform(severity), mark, query);
      if (organizationId)
        await recordPlatformRead(tx, organizationId, 'platform.notifications.read', { filters: input });
      return result;
    });
  }

  async platformOpenItems(userId: string, input: Query): Promise<PlatformOpenItemList> {
    const unknown = Object.keys(input).filter((key) => key !== 'organizationId');
    if (unknown.length) throw new BadRequestException(`Unsupported query fields: ${unknown.join(', ')}`);
    const organizationId = parseOrganizationId(input.organizationId);
    return this.asAdmin(userId, organizationId, async (tx) => ({
      groups: await this.platformGroups(tx, organizationId),
    }));
  }

  async platformMarkRead(userId: string, body: unknown): Promise<NotificationReadMark> {
    const upToSequence = parseMarkRead(body);
    return this.asAdmin(userId, null, async (tx) => ({
      lastReadSequence: await this.notifications.markRead(tx, userId, null, upToSequence),
    }));
  }

  /**
   * A page of the main view (after the user's start) or, with `earlier`, of what came before it,
   * and whether the main view has anything before it to offer.
   */
  private async feedPage(
    tx: DrizzleDb,
    scope: string | null,
    feed: FeedTypes,
    rate: Rate,
    mark: ReadMark,
    query: FeedQuery,
  ): Promise<NotificationPage> {
    const read = (earlier: boolean) => (beforeSequence: number | null, limit: number) =>
      this.notifications.feed(tx, scope, feed, { beforeSequence, startSequence: mark.startSequence, earlier }, limit);
    const result = await page(read(query.earlier), rate, query.beforeSequence, query.limit, mark.lastReadSequence);
    // One indexed read of the newest events before the start, rated one by one (a platform rule or
    // severity filter may leave some out); not a grouped page. A full probe with no match still
    // offers the earlier view: hiding what is there is worse than one empty page.
    let hasEarlier = false;
    if (!query.earlier) {
      const probe = await this.notifications.earlierEvents(tx, scope, feed, mark.startSequence, EARLIER_PROBE);
      hasEarlier = probe.some((event) => rate(event as FeedRow) !== null) || probe.length === EARLIER_PROBE;
    }
    return { ...result, hasEarlier };
  }

  /** What is waiting in the organization for `userId` in `role`, oldest first. */
  private async consoleOpenItemsIn(
    tx: DrizzleDb,
    organizationId: string,
    userId: string,
    role: Role,
  ): Promise<OpenItem[]> {
    const items = await this.notifications.failedVoucherPublishes(tx, organizationId);
    if (role === 'OWNER') {
      const now = new Date();
      items.push(
        ...(await this.notifications.pendingVoucherApprovals(tx, organizationId)),
        ...(await this.notifications.pendingCampaignApprovals(tx, organizationId, now)),
        ...(await this.notifications.underpaidOrders(tx, organizationId, now)),
        ...(await this.notifications.authorizationRenewals(tx, organizationId, userId, now)),
      );
      const license = await this.licenses.current(organizationId, now, tx);
      const state = license && licenseState(license.endsAt, now);
      // A closing organization can't renew, so nothing waits for its Owner.
      if (license && state && state !== 'ACTIVE' && !(await isClosing(tx, organizationId)))
        items.push({
          kind: 'licenseRenewal',
          id: license.id,
          organizationId,
          createdAt: license.endsAt.toISOString(),
          state,
          tier: license.tier,
          planName: license.planName,
          endsAt: license.endsAt.toISOString(),
          graceEndsAt: graceEndsAt(license.endsAt).toISOString(),
        });
    }
    return items.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  /** The platform's open items by organization, the busiest first, then the one waiting longest. */
  private async platformGroups(tx: DrizzleDb, organizationId: string | null): Promise<PlatformOpenItemGroup[]> {
    const items = [
      ...(await this.notifications.pendingChangeRequests(tx, organizationId)),
      ...(await this.notifications.transfersNeedingAction(tx, organizationId)),
      ...(await this.identityAlerts.openItems(tx, organizationId)),
    ];
    const byOrganization = new Map<string | null, OpenItem[]>();
    for (const item of items) {
      const group = byOrganization.get(item.organizationId) ?? [];
      group.push(item);
      byOrganization.set(item.organizationId, group);
    }
    const names = await this.notifications.organizationNames(
      tx,
      [...byOrganization.keys()].filter((id): id is string => id !== null),
    );
    return [...byOrganization.entries()]
      .map(([id, group]) => ({
        organizationId: id,
        organizationName: id ? (names.get(id) ?? null) : null,
        items: group.sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
      }))
      .sort((a, b) => b.items.length - a.items.length || a.items[0].createdAt.localeCompare(b.items[0].createdAt));
  }

  private async asMember<T>(
    userId: string,
    organizationId: string,
    work: (tx: DrizzleDb, role: Role) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.organizations.withEditorAccess(userId, organizationId, work);
    } catch (error) {
      if (error instanceof ConsoleAccessError) throw new ForbiddenException(CONSOLE_DENIED);
      throw error;
    }
  }

  private async asAdmin<T>(userId: string, organizationId: string | null, work: (tx: DrizzleDb) => Promise<T>) {
    try {
      return await this.organizations.withPlatformAdmin(userId, organizationId, work);
    } catch (error) {
      if (error instanceof ConsoleAccessError) throw new ForbiddenException('System Admin access is required');
      if (error instanceof ConsoleNotFoundError) throw new NotFoundException('Organization not found');
      throw error;
    }
  }
}

/**
 * One page of a feed. Rows `rate` leaves out don't count, so it reads on (up to
 * `MAX_READS_PER_PAGE` reads) to fill the page, and the cursor is the last row it looked at.
 */
async function page(
  read: (beforeSequence: number | null, limit: number) => Promise<FeedRow[]>,
  rate: Rate,
  beforeSequence: number | null,
  limit: number,
  mark: number,
): Promise<Omit<NotificationPage, 'hasEarlier'>> {
  const items: Notification[] = [];
  let cursor = beforeSequence;
  for (let reads = 0; reads < MAX_READS_PER_PAGE; reads++) {
    const rows = await read(cursor, limit);
    for (const row of rows) {
      const severity = rate(row);
      if (severity) items.push(toNotification(row, severity, mark));
      if (items.length === limit) return { items, nextBeforeSequence: row.sequence };
    }
    if (rows.length < limit) return { items, nextBeforeSequence: null };
    cursor = rows[rows.length - 1].sequence;
  }
  return { items, nextBeforeSequence: cursor };
}

function toNotification(row: FeedRow, severity: NotificationSeverity, mark: number): Notification {
  return {
    id: row.id,
    sequence: row.sequence,
    type: row.type as OrganizationEventType,
    severity,
    organizationId: row.organizationId,
    count: row.count,
    firstAt: row.firstAt.toISOString(),
    lastAt: row.lastAt.toISOString(),
    data: row.payload,
    unread: row.sequence > mark,
  };
}

function counts(items: OpenItem[]): OpenItemCounts {
  const byKind: OpenItemCounts['byKind'] = {};
  for (const item of items) byKind[item.kind] = (byKind[item.kind] ?? 0) + 1;
  return { total: items.length, byKind };
}

function parseFeedQuery(input: Query, keys: string[]) {
  const unknown = Object.keys(input).filter((key) => !keys.includes(key));
  if (unknown.length) throw new BadRequestException(`Unsupported query fields: ${unknown.join(', ')}`);
  const limit = input.limit === undefined ? DEFAULT_LIMIT : Number(input.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT)
    throw new BadRequestException(`limit must be 1–${MAX_LIMIT}`);
  const beforeSequence = input.beforeSequence === undefined ? null : Number(input.beforeSequence);
  if (beforeSequence !== null && (!Number.isSafeInteger(beforeSequence) || beforeSequence < 1))
    throw new BadRequestException('beforeSequence must be a positive whole number');
  if (input.earlier !== undefined && input.earlier !== 'true' && input.earlier !== 'false')
    throw new BadRequestException('earlier must be true or false');
  return { beforeSequence, limit, earlier: input.earlier === 'true' };
}

type FeedQuery = ReturnType<typeof parseFeedQuery>;

function parseOrganizationId(value: unknown): string | null {
  if (value === undefined) return null;
  if (typeof value !== 'string' || !UUID.test(value)) throw new BadRequestException('organizationId must be a UUID');
  return value;
}

function parseSeverity(value: unknown): NotificationSeverity | undefined {
  if (value === undefined) return undefined;
  if (!NOTIFICATION_SEVERITIES.includes(value as NotificationSeverity))
    throw new BadRequestException(`severity must be one of ${NOTIFICATION_SEVERITIES.join(', ')}`);
  return value as NotificationSeverity;
}

function parseMarkRead(body: unknown): number {
  const value = (body as { upToSequence?: unknown } | undefined)?.upToSequence;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new BadRequestException('upToSequence must be a whole number, 0 or more');
  return value;
}
