import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { AnalyticsStore } from '#infra/clients/clickhouse/analytics-store.js';
import { AnalyticsExportRepository, type PageQuery } from '#infra/db/repositories/analytics-export.repository.js';
import { OrganizationEventsRepository } from '#infra/db/repositories/events.repository.js';

const INTERVAL_MS = Number(process.env.ANALYTICS_EXPORT_INTERVAL_MS ?? 5_000);
const RECONCILE_INTERVAL_MS = Number(process.env.ANALYTICS_RECONCILE_INTERVAL_MS ?? 3_600_000);
/** How far back the hourly re-copy reaches: twice its interval, so a missed pass still overlaps. */
const RECONCILE_LOOKBACK_FACTOR = 2;
/**
 * An outbox `sequence` is assigned at insert, not at commit (see the outbox's schema), so an event
 * can become visible after a higher one. Each pass reads again from the highest sequence it had
 * seen at least this long ago, as the console stream does (`OrganizationEventHub`).
 */
export const LATE_COMMIT_WINDOW_MS = 60_000;
const PAGE = 1_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TRANSACTION_KEYS = new Set(['transactionId', 'reversalTransactionId', 'reversedTransactionId']);

/** The rows an outbox event names, found by their field names anywhere in its payload. */
export function rowsNamedBy(payload: unknown, into: RowIds = emptyRowIds()): RowIds {
  if (typeof payload !== 'object' || payload === null) return into;
  for (const [key, value] of Object.entries(payload)) {
    if (typeof value === 'string' && UUID.test(value)) {
      if (TRANSACTION_KEYS.has(key)) into.transactions.add(value);
      else if (key === 'voucherOwnershipId') into.ownerships.add(value);
      else if (key === 'organizationEndUserId') into.members.add(value);
    } else if (typeof value === 'object') rowsNamedBy(value, into);
  }
  return into;
}

export interface RowIds {
  transactions: Set<string>;
  ownerships: Set<string>;
  members: Set<string>;
}

const emptyRowIds = (): RowIds => ({ transactions: new Set(), ownerships: new Set(), members: new Set() });

/**
 * Keeps the ClickHouse analytics copy in step with Postgres (OCT-76). Off unless `CLICKHOUSE_URL`
 * is set. Postgres stays the system of record; this only reads it, by id, from the worker process.
 *
 * - **First run** (no saved cursor): applies the schema, then copies every transaction, voucher
 *   ownership and member, page by page.
 * - **Every pass** (`ANALYTICS_EXPORT_INTERVAL_MS`, 5 s): reads the outbox from its cursor, collects
 *   the rows each event names (a transaction, a voucher ownership, a member), and copies their
 *   current state. The outbox is the change feed: no trigger or second log is added.
 * - **Every hour** (`ANALYTICS_RECONCILE_INTERVAL_MS`): copies again every row whose `updated_at`
 *   falls in the last two hours. That covers what records no event (a member enrolled without a
 *   transaction) and a commit later than the late-commit window.
 *
 * Copying a row again is harmless: ClickHouse keeps its newest version.
 */
@Injectable()
export class AnalyticsExportWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AnalyticsExportWorker.name);
  private timer?: NodeJS.Timeout;
  private running = false;
  private schemaReady = false;
  /** Where the next pass reads from; null until the saved cursor (or a first copy) sets it. */
  private readFrom: number | null = null;
  private saved: number | null = null;
  /** The highest sequence each recent pass reached, oldest first, to find the safe cursor. */
  private seen: { at: number; sequence: number }[] = [];
  private lastReconcile = 0;

  constructor(
    private readonly store: AnalyticsStore,
    private readonly source: AnalyticsExportRepository,
    private readonly events: OrganizationEventsRepository,
  ) {}

  onModuleInit(): void {
    if (!this.store.enabled) {
      this.logger.log('ClickHouse is not configured (CLICKHOUSE_URL): the analytics export is off');
      return;
    }
    this.timer = setInterval(() => void this.tick(), INTERVAL_MS);
    void this.tick();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** One round: the first copy if needed, a pass over the outbox, and the hourly re-copy when due. */
  async tick(now = Date.now()): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      if (!this.schemaReady) {
        await this.store.applySchema();
        this.schemaReady = true;
      }
      if (this.readFrom === null) {
        this.saved = await this.store.outboxCursor();
        this.readFrom = this.saved ?? (await this.copyAll(now));
      }
      await this.exportOnce(now);
      if (now - this.lastReconcile >= RECONCILE_INTERVAL_MS) {
        // The first copy just covered everything; the next re-copy is an interval away.
        if (this.lastReconcile > 0) await this.reconcile(now);
        this.lastReconcile = now;
      }
    } catch (error: unknown) {
      this.logger.error(`analytics export failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.running = false;
    }
  }

  /**
   * Copies every row. Returns the outbox sequence to read from next: the latest when the copy
   * started, so every later event is read again. An event before it whose transaction commits
   * after the copy read is caught by the hourly re-copy.
   */
  async copyAll(now = Date.now()): Promise<number> {
    const latest = await this.events.latestSequence();
    const copied = await this.copyPages();
    this.seen = [{ at: now, sequence: latest }];
    this.logger.log(`copied ${copied} rows to ClickHouse; reading the outbox from sequence ${latest}`);
    return latest;
  }

  /** Reads the outbox from `readFrom` to its end and copies the rows it names. */
  async exportOnce(now = Date.now()): Promise<void> {
    if (this.readFrom === null) throw new Error('exportOnce before the cursor is known');
    let after = this.readFrom;
    for (;;) {
      const page = await this.source.eventsAfter(after, PAGE);
      if (page.length === 0) break;
      const ids = emptyRowIds();
      for (const event of page) rowsNamedBy(event.payload, ids);
      await this.copyIds(ids);
      after = page.at(-1)!.sequence;
      if (page.length < PAGE) break;
    }
    this.seen.push({ at: now, sequence: after });
    // The safe cursor: the highest sequence seen at least the late-commit window ago.
    const old = this.seen.filter((entry) => entry.at <= now - LATE_COMMIT_WINDOW_MS);
    if (old.length === 0) return;
    const safe = old.at(-1)!;
    this.seen = this.seen.slice(old.length - 1);
    this.readFrom = safe.sequence;
    if (this.saved !== safe.sequence) {
      await this.store.saveOutboxCursor(safe.sequence);
      this.saved = safe.sequence;
    }
  }

  /** Copies again every row changed in the lookback; returns how many. */
  async reconcile(now = Date.now()): Promise<number> {
    const since = new Date(now - RECONCILE_INTERVAL_MS * RECONCILE_LOOKBACK_FACTOR);
    const copied = await this.copyPages(since);
    if (copied > 0) this.logger.log(`re-copied ${copied} rows changed since ${since.toISOString()}`);
    return copied;
  }

  private async copyIds(ids: RowIds): Promise<void> {
    for (const chunk of chunks([...ids.transactions]))
      await this.store.upsertTransactions(await this.source.transactions(chunk));
    for (const chunk of chunks([...ids.ownerships]))
      await this.store.upsertOwnerships(await this.source.ownerships(chunk));
    for (const chunk of chunks([...ids.members])) await this.store.upsertMembers(await this.source.members(chunk));
  }

  private async copyPages(since?: Date): Promise<number> {
    return (
      (await this.copyTable(
        (page) => this.source.transactionsPage(page),
        (rows) => this.store.upsertTransactions(rows),
        since,
      )) +
      (await this.copyTable(
        (page) => this.source.ownershipsPage(page),
        (rows) => this.store.upsertOwnerships(rows),
        since,
      )) +
      (await this.copyTable(
        (page) => this.source.membersPage(page),
        (rows) => this.store.upsertMembers(rows),
        since,
      ))
    );
  }

  private async copyTable<T extends { id: string }>(
    read: (page: PageQuery) => Promise<T[]>,
    write: (rows: T[]) => Promise<void>,
    since?: Date,
  ): Promise<number> {
    let afterId: string | null = null;
    let total = 0;
    for (;;) {
      const rows = await read({ afterId, limit: PAGE, since });
      if (rows.length === 0) break;
      await write(rows);
      total += rows.length;
      afterId = rows.at(-1)!.id;
      if (rows.length < PAGE) break;
    }
    return total;
  }
}

function chunks<T>(items: T[], size = 500): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
