import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Injectable } from '@nestjs/common';
import { ClickHouseClient, type ClickHouseParams } from './clickhouse.client.js';

/** `api/db/clickhouse`, from `src/` and from `dist/` alike. */
const SCHEMA_FOLDER = fileURLToPath(new URL('../../../../db/clickhouse', import.meta.url));
const OUTBOX_CURSOR = 'outbox_sequence';
const DAY_MS = 24 * 60 * 60 * 1000;

export interface AnalyticsRange {
  from: Date;
  to: Date;
}

/** A `loyalty_transactions` row as analytics keeps it. */
export interface TransactionFact {
  id: string;
  organizationId: string;
  memberId: string;
  transactionType: string;
  status: string;
  pointsAmount: number;
  /** For a REVERSAL, the type of the transaction it undid. */
  reversesType: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/** A `voucher_ownerships` row as analytics keeps it, with its voucher's organization. */
export interface OwnershipFact {
  id: string;
  organizationId: string;
  status: string;
  claimedAt: Date;
  redeemedAt: Date | null;
  expiresAt: Date | null;
  updatedAt: Date;
}

export interface MemberFact {
  id: string;
  organizationId: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface StoreTotals {
  earned: number;
  redeemed: number;
  reversedEarned: number;
  reversedRedeemed: number;
  activeMembers: number;
}

export interface StoreVoucherTotals {
  claimed: number;
  redeemed: number;
  expiredUnused: number;
}

export interface StoreDay {
  start: Date;
  earned: number;
  redeemed: number;
}

/** ClickHouse's `DateTime64(3, 'UTC')` text: `2026-11-29 08:15:00.123`. */
const at = (date: Date) => date.toISOString().replace('T', ' ').replace('Z', '');
const atOrNull = (date: Date | null) => (date ? at(date) : null);
const FROM = "{from:DateTime64(3, 'UTC')}";
const TO = "{to:DateTime64(3, 'UTC')}";

/**
 * The derived analytics copy in ClickHouse (OCT-76): what `AnalyticsExportWorker` writes and what
 * program analytics reads once it is configured. Each figure here answers exactly what
 * `ProgramAnalyticsRepository` answers from Postgres, on the same rows: CONFIRMED transactions by
 * their `created_at`, vouchers by their own timestamps.
 *
 * Off unless `CLICKHOUSE_URL` is set; then program analytics reads Postgres, as before.
 */
@Injectable()
export class AnalyticsStore {
  private readonly client: ClickHouseClient | null;

  constructor() {
    const url = process.env.CLICKHOUSE_URL;
    this.client = url
      ? new ClickHouseClient({
          url,
          database: process.env.CLICKHOUSE_DATABASE ?? 'octap_analytics',
          user: process.env.CLICKHOUSE_USER,
          password: process.env.CLICKHOUSE_PASSWORD,
        })
      : null;
  }

  get enabled(): boolean {
    return this.client !== null;
  }

  /** Creates the database and applies every schema file, in order. Each statement is idempotent. */
  async applySchema(): Promise<void> {
    const client = this.require();
    const database = process.env.CLICKHOUSE_DATABASE ?? 'octap_analytics';
    if (!/^[a-z_][a-z0-9_]*$/.test(database)) throw new Error(`Invalid CLICKHOUSE_DATABASE: ${database}`);
    await client.command(`CREATE DATABASE IF NOT EXISTS ${database}`, {}, true);
    for (const file of readdirSync(SCHEMA_FOLDER)
      .filter((name) => name.endsWith('.sql'))
      .sort()) {
      const statements = readFileSync(`${SCHEMA_FOLDER}/${file}`, 'utf8')
        .split('\n')
        .filter((line) => !line.trimStart().startsWith('--'))
        .join('\n')
        .split(';')
        .map((statement) => statement.trim())
        .filter(Boolean);
      for (const statement of statements) await client.command(statement);
    }
  }

  async upsertTransactions(rows: readonly TransactionFact[]): Promise<void> {
    await this.require().insert(
      'loyalty_transactions',
      rows.map((row) => ({
        id: row.id,
        organization_id: row.organizationId,
        member_id: row.memberId,
        transaction_type: row.transactionType,
        status: row.status,
        points_amount: row.pointsAmount,
        reverses_type: row.reversesType,
        created_at: at(row.createdAt),
        version: row.updatedAt.getTime(),
      })),
    );
  }

  async upsertOwnerships(rows: readonly OwnershipFact[]): Promise<void> {
    await this.require().insert(
      'voucher_ownerships',
      rows.map((row) => ({
        id: row.id,
        organization_id: row.organizationId,
        status: row.status,
        claimed_at: at(row.claimedAt),
        redeemed_at: atOrNull(row.redeemedAt),
        expires_at: atOrNull(row.expiresAt),
        version: row.updatedAt.getTime(),
      })),
    );
  }

  async upsertMembers(rows: readonly MemberFact[]): Promise<void> {
    await this.require().insert(
      'members',
      rows.map((row) => ({
        id: row.id,
        organization_id: row.organizationId,
        created_at: at(row.createdAt),
        version: row.updatedAt.getTime(),
      })),
    );
  }

  /** The outbox sequence the export has safely read up to; null before its first full copy. */
  async outboxCursor(): Promise<number | null> {
    const [row] = await this.require().query<{ value: number }>(
      'SELECT value FROM export_state FINAL WHERE name = {name:String}',
      { name: OUTBOX_CURSOR },
    );
    return row ? Number(row.value) : null;
  }

  async saveOutboxCursor(sequence: number): Promise<void> {
    await this.require().insert('export_state', [{ name: OUTBOX_CURSOR, value: sequence, version: Date.now() }]);
  }

  async totals(organizationId: string, range: AnalyticsRange): Promise<StoreTotals> {
    const [row] = await this.require().query<Record<string, number>>(
      `SELECT
         sumIf(points_amount, transaction_type = 'EARN') AS earned,
         sumIf(points_amount, transaction_type = 'REDEEM') AS redeemed,
         sumIf(points_amount, transaction_type = 'REVERSAL' AND reverses_type = 'EARN') AS reversed_earned,
         sumIf(points_amount, transaction_type = 'REVERSAL' AND reverses_type = 'REDEEM') AS reversed_redeemed,
         uniqExactIf(member_id, transaction_type IN ('EARN', 'REDEEM')) AS active_members
       FROM loyalty_transactions FINAL
       WHERE organization_id = {organizationId:UUID} AND status = 'CONFIRMED'
         AND created_at >= ${FROM} AND created_at < ${TO}`,
      rangeParams(organizationId, range),
    );
    return {
      earned: Number(row?.earned ?? 0),
      redeemed: Number(row?.redeemed ?? 0),
      reversedEarned: Number(row?.reversed_earned ?? 0),
      reversedRedeemed: Number(row?.reversed_redeemed ?? 0),
      activeMembers: Number(row?.active_members ?? 0),
    };
  }

  async enrolledMembers(organizationId: string): Promise<number> {
    const [row] = await this.require().query<{ total: number }>(
      'SELECT count() AS total FROM members FINAL WHERE organization_id = {organizationId:UUID}',
      { organizationId },
    );
    return Number(row?.total ?? 0);
  }

  /** As `ProgramAnalyticsRepository.voucherTotals`: an unused voucher past `expiresAt` counts up to now. */
  async voucherTotals(organizationId: string, range: AnalyticsRange): Promise<StoreVoucherTotals> {
    const expiredBefore = new Date(Math.min(range.to.getTime(), Date.now()));
    const [row] = await this.require().query<Record<string, number>>(
      `SELECT
         countIf(claimed_at >= ${FROM} AND claimed_at < ${TO}) AS claimed,
         countIf(status = 'REDEEMED' AND redeemed_at >= ${FROM} AND redeemed_at < ${TO}) AS redeemed,
         countIf(status IN ('AVAILABLE', 'EXPIRED') AND expires_at >= ${FROM}
           AND expires_at < {expiredBefore:DateTime64(3, 'UTC')}) AS expired_unused
       FROM voucher_ownerships FINAL
       WHERE organization_id = {organizationId:UUID}`,
      { ...rangeParams(organizationId, range), expiredBefore: at(expiredBefore) },
    );
    return {
      claimed: Number(row?.claimed ?? 0),
      redeemed: Number(row?.redeemed ?? 0),
      expiredUnused: Number(row?.expired_unused ?? 0),
    };
  }

  /** One row per UTC day the window touches, empty days included, as the Postgres trend. */
  async dailyTrend(organizationId: string, range: AnalyticsRange): Promise<StoreDay[]> {
    const rows = await this.require().query<{ day: string; earned: number; redeemed: number }>(
      `SELECT
         toString(toDate(created_at)) AS day,
         sumIf(points_amount, transaction_type = 'EARN') AS earned,
         sumIf(points_amount, transaction_type = 'REDEEM') AS redeemed
       FROM loyalty_transactions FINAL
       WHERE organization_id = {organizationId:UUID} AND status = 'CONFIRMED'
         AND created_at >= ${FROM} AND created_at < ${TO}
       GROUP BY day`,
      rangeParams(organizationId, range),
    );
    const byDay = new Map(rows.map((row) => [row.day, row]));
    const days: StoreDay[] = [];
    for (let start = Math.floor(range.from.getTime() / DAY_MS) * DAY_MS; start < range.to.getTime(); start += DAY_MS) {
      const row = byDay.get(new Date(start).toISOString().slice(0, 10));
      days.push({ start: new Date(start), earned: Number(row?.earned ?? 0), redeemed: Number(row?.redeemed ?? 0) });
    }
    return days;
  }

  private require(): ClickHouseClient {
    if (!this.client) throw new Error('ClickHouse is not configured (CLICKHOUSE_URL)');
    return this.client;
  }
}

function rangeParams(organizationId: string, range: AnalyticsRange): ClickHouseParams {
  return { organizationId, from: at(range.from), to: at(range.to) };
}
