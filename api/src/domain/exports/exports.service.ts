import { createHash, randomBytes } from 'node:crypto';
import {
  BadRequestException,
  ForbiddenException,
  GoneException,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { Redis } from 'ioredis';
import { EXPORT_TOO_LARGE, type ExportDataset, type ExportLink } from '@octap/contracts';
import { REDIS_CLIENT } from '#infra/cache/redis.provider.js';
import { ConsoleAccessError } from '#infra/db/repositories/console-access.js';
import { ConsoleOrganizationsRepository } from '#infra/db/repositories/console-organizations.repository.js';
import {
  ExportsRepository,
  type ExportRange,
  type TimeCursor,
  type TransactionExportFilters,
} from '#infra/db/repositories/exports.repository.js';
import { ProgramAnalyticsRepository } from '#infra/db/repositories/program-analytics.repository.js';
import type { AuditActor } from '#observability/request-context.js';
import { BOM, csvLine } from './csv.js';

/** A file over this many rows is refused before anything is sent: narrow the dates or filters. */
export const MAX_ROWS = 100_000;
/** How long a download link works, once. */
export const LINK_TTL_SECONDS = 300;
const PAGE = 1_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TRANSACTION_TYPES = ['ADJUSTMENT', 'EARN', 'EXPIRY', 'REDEEM', 'REVERSAL', 'TRANSFER'];
const TRANSACTION_STATUSES = ['AWAITING_BUDGET', 'CONFIRMED', 'FAILED', 'PENDING', 'REVERSED'];

/**
 * Each dataset: who may export it (Owners only for personal data and the audit log), which filters it
 * takes, and its columns.
 */
const DATASETS: Record<ExportDataset, { ownerOnly: boolean; keys: string[]; header: string[] }> = {
  transactions: {
    ownerOnly: false,
    keys: ['from', 'to', 'type', 'status', 'memberId'],
    header: [
      'created_at',
      'transaction_id',
      'member_id',
      'type',
      'status',
      'points',
      'purchase_amount',
      'campaign_id',
      'reverses_transaction_id',
    ],
  },
  members: {
    ownerOnly: true,
    keys: [],
    header: [
      'member_id',
      'name',
      'email',
      'phone',
      'phone_verified_at',
      'status',
      'level',
      'joined_at',
      'lifetime_earned',
      'lifetime_redeemed',
      'last_activity_at',
      // Last, so a sheet built on the earlier columns keeps working. Empty unless the member gave it to
      // this business at sign-up (sign-in fields).
      'date_of_birth',
      'gender',
      'address',
      'occupation',
      'monthly_income',
      'marital_status',
      // When the member agreed to offers on each channel; empty while they haven't.
      'email_marketing_consent_at',
      'sms_marketing_consent_at',
      'zalo_marketing_consent_at',
    ],
  },
  vouchers: {
    ownerOnly: false,
    keys: ['from', 'to'],
    header: [
      'claimed_at',
      'claim_id',
      'voucher_id',
      'voucher_code',
      'voucher_title',
      'campaign_id',
      'member_id',
      'status',
      'redeemed_at',
      'expires_at',
    ],
  },
  'program-report': {
    ownerOnly: false,
    keys: ['from', 'to'],
    header: ['day_utc', 'earned', 'redeemed'],
  },
  'audit-log': {
    ownerOnly: true,
    keys: ['from', 'to', 'action'],
    header: ['occurred_at', 'actor_type', 'actor_id', 'action', 'target_type', 'target_id', 'request_id', 'changes'],
  },
};

export const EXPORT_DATASETS = Object.keys(DATASETS) as ExportDataset[];

/** Datasets only an Owner may export: members' personal data and the audit log. */
export const OWNER_ONLY_DATASETS = EXPORT_DATASETS.filter((dataset) => DATASETS[dataset].ownerOnly);

type AccessTx = Parameters<Parameters<ConsoleOrganizationsRepository['withAccess']>[3]>[0];

/**
 * An export plan back from what a job stored: the checked filters (`from`/`to` included), so the
 * worker writes the file that was asked for, as it was counted.
 */
export function planOf(job: {
  organizationId: string;
  dataset: string;
  filters: Record<string, string>;
  timeZone: string;
  rowCount: number;
  filename: string;
}): ExportPlan {
  const dataset = job.dataset as ExportDataset;
  const now = new Date();
  const range = {
    from: job.filters.from ? new Date(job.filters.from) : new Date(now.getTime() - 30 * DAY_MS),
    to: job.filters.to ? new Date(job.filters.to) : now,
  };
  return {
    organizationId: job.organizationId,
    dataset,
    range,
    filters: job.filters,
    timeZone: job.timeZone,
    rows: job.rowCount,
    filename: job.filename,
  };
}

/** Everything a file needs, checked: who asked, what, with which filters, and how many rows. */
export interface ExportPlan {
  organizationId: string;
  dataset: ExportDataset;
  range: ExportRange;
  filters: Record<string, string>;
  timeZone: string;
  rows: number;
  filename: string;
}

interface StoredLink {
  userId: string;
  organizationId: string;
  dataset: ExportDataset;
  input: Record<string, string>;
}

/**
 * CSV exports. `plan` checks the caller's access, the filters and the row limit, and records the export
 * in the audit log, all before a byte is sent; `lines` then streams the file page by page. A download
 * link stores the request for 5 minutes under a hash of a random token; using it plans again as the
 * user who asked, so access lost meanwhile ends the link.
 */
@Injectable()
export class ExportsService {
  constructor(
    private readonly organizations: ConsoleOrganizationsRepository,
    private readonly exports: ExportsRepository,
    private readonly analytics: ProgramAnalyticsRepository,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  /** `file` is `<dataset>.csv`. */
  async plan(
    userId: string,
    organizationId: string,
    file: string,
    input: Record<string, unknown>,
    options: {
      record?: boolean;
      actor?: AuditActor;
      /** The most rows allowed: `MAX_ROWS` to stream; a background job allows more. */
      maxRows?: number;
      /** Runs in the same transaction, after the checks and the audit row (e.g. to queue a job). */
      andThen?: (tx: AccessTx, plan: ExportPlan) => Promise<void>;
    } = {},
  ): Promise<ExportPlan> {
    const dataset = datasetOf(file);
    const { range, filters } = parseFilters(dataset, input);
    const spec = DATASETS[dataset];
    const maxRows = options.maxRows ?? MAX_ROWS;
    const filename = `octap-${dataset}-${new Date().toISOString().slice(0, 10)}.csv`;
    const run = async (tx: AccessTx) => {
      const rows = await this.count(organizationId, dataset, range, filters);
      if (rows > maxRows)
        throw new BadRequestException(
          maxRows === MAX_ROWS
            ? {
                message: `This export has ${rows} rows; the limit is ${MAX_ROWS}. Narrow the dates or filters, or run it in the background.`,
                error: EXPORT_TOO_LARGE,
                statusCode: 400,
              }
            : `This export has ${rows} rows; the limit is ${maxRows}. Narrow the dates or filters.`,
        );
      const timeZone = await this.exports.timeZoneOf(tx, organizationId);
      if (options.record !== false)
        await this.exports.recordExport(tx, organizationId, dataset, { ...filters, rows }, options.actor);
      if (options.andThen)
        await options.andThen(tx, { organizationId, dataset, range, filters, rows, timeZone, filename });
      return { rows, timeZone };
    };
    let checked: { rows: number; timeZone: string };
    try {
      checked = spec.ownerOnly
        ? await this.organizations.withOwnerAccess(userId, organizationId, run)
        : await this.organizations.withAccess(userId, organizationId, false, run);
    } catch (error) {
      if (error instanceof ConsoleAccessError)
        throw new ForbiddenException(
          spec.ownerOnly ? `Only the Owner can export ${dataset}` : 'Organization access is required',
        );
      throw error;
    }
    return { organizationId, dataset, range, filters, ...checked, filename };
  }

  /** The file, line by line: the byte order mark and the header, then the rows in a fixed order. */
  async *lines(plan: ExportPlan): AsyncGenerator<string> {
    const zone = plan.timeZone;
    yield BOM + csvLine(DATASETS[plan.dataset].header, zone);
    const org = plan.organizationId;
    switch (plan.dataset) {
      case 'transactions': {
        const filters: TransactionExportFilters = { range: plan.range, ...plan.filters };
        let cursor: TimeCursor | undefined;
        for (;;) {
          const rows = await this.exports.transactionsPage(org, filters, PAGE, cursor);
          for (const row of rows)
            yield csvLine(
              [
                row.createdAt,
                row.id,
                row.memberId,
                row.type,
                row.status,
                row.pointsAmount,
                row.purchaseAmount,
                row.campaignId,
                row.reversesTransactionId,
              ],
              zone,
            );
          if (rows.length < PAGE) return;
          cursor = { at: rows.at(-1)!.cursorAt, id: rows.at(-1)!.id };
        }
      }
      case 'members': {
        let afterId: string | undefined;
        for (;;) {
          const rows = await this.exports.membersPage(org, PAGE, afterId);
          for (const row of rows)
            yield csvLine(
              [
                row.id,
                row.displayName,
                row.email,
                row.phoneNumber,
                row.phoneVerifiedAt,
                row.status,
                row.levelMode && row.levelMode !== 'OFF' ? row.levelName : null,
                row.joinedAt,
                row.lifetimeEarned,
                row.lifetimeRedeemed,
                row.lastActivityAt,
                row.dateOfBirth,
                row.gender,
                row.address,
                row.occupation,
                row.monthlyIncome,
                row.maritalStatus,
                row.emailMarketingConsentAt,
                row.smsMarketingConsentAt,
                row.zaloMarketingConsentAt,
              ],
              zone,
            );
          if (rows.length < PAGE) return;
          afterId = rows.at(-1)!.id;
        }
      }
      case 'vouchers': {
        let cursor: TimeCursor | undefined;
        for (;;) {
          const rows = await this.exports.vouchersPage(org, plan.range, PAGE, cursor);
          for (const row of rows)
            yield csvLine(
              [
                row.claimedAt,
                row.id,
                row.voucherId,
                row.code,
                row.title,
                row.campaignId,
                row.memberId,
                row.status,
                row.redeemedAt,
                row.expiresAt,
              ],
              zone,
            );
          if (rows.length < PAGE) return;
          cursor = { at: rows.at(-1)!.cursorAt, id: rows.at(-1)!.id };
        }
      }
      case 'program-report': {
        for (const day of await this.analytics.dailyTrendOf(org, plan.range))
          yield csvLine([day.start.toISOString().slice(0, 10), day.earned, day.redeemed], zone);
        return;
      }
      case 'audit-log': {
        // As many rows as counted, no more. Planning recorded this export in the same log after
        // counting it, and later actions may land in the range while the file streams. The log grows at
        // the end (by sequence), so the first `plan.rows` are the ones counted, almost always: a
        // sequence is taken at insert, not commit, so an entry inserted before the count but committed
        // after it can still take the place of the last counted one.
        let left = plan.rows;
        let afterSequence: number | undefined;
        while (left > 0) {
          const want = Math.min(PAGE, left);
          const rows = await this.exports.auditPage(org, plan.range, want, plan.filters.action, afterSequence);
          for (const row of rows)
            yield csvLine(
              [
                row.occurredAt,
                row.actorType,
                row.actorId,
                row.action,
                row.targetType,
                row.targetId,
                row.requestId,
                row.changes === null ? null : JSON.stringify(row.changes),
              ],
              zone,
            );
          if (rows.length < want) return;
          left -= rows.length;
          afterSequence = rows.at(-1)!.sequence;
        }
        return;
      }
    }
  }

  /**
   * A download link for the file, for 5 minutes, used once. The filters and the access are checked now
   * (a bad request fails here, not when the link is opened) and again when it is used.
   */
  async createLink(userId: string, organizationId: string, input: Record<string, unknown>): Promise<ExportLink> {
    const base = process.env.PUBLIC_API_URL;
    if (!base) throw new ServiceUnavailableException('Export links are not configured (PUBLIC_API_URL)');
    const { dataset, ...query } = (input ?? {}) as Record<string, unknown>;
    if (typeof dataset !== 'string')
      throw new BadRequestException(`dataset must be one of ${EXPORT_DATASETS.join(', ')}`);
    const plan = await this.plan(userId, organizationId, `${dataset}.csv`, query, { record: false });
    const token = randomBytes(24).toString('base64url');
    const stored: StoredLink = { userId, organizationId, dataset: plan.dataset, input: { ...stringsOf(query) } };
    await this.redis.set(this.key(token), JSON.stringify(stored), 'EX', LINK_TTL_SECONDS);
    return {
      dataset: plan.dataset,
      url: `${base.replace(/\/+$/, '')}/v1/exports/${token}/${plan.filename}`,
      expiresAt: new Date(Date.now() + LINK_TTL_SECONDS * 1000).toISOString(),
      rows: plan.rows,
    };
  }

  /**
   * Uses a link once: plans the file again as the user who asked for it, for the dataset the link was
   * made for. The file name in the URL is only for the download.
   */
  async fromLink(token: string): Promise<ExportPlan> {
    if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) throw new NotFoundException('No such export link');
    const raw = await this.redis.getdel(this.key(token));
    if (!raw) throw new GoneException('This export link expired or was already used. Ask for a new one.');
    const stored = JSON.parse(raw) as StoredLink;
    return this.plan(stored.userId, stored.organizationId, `${stored.dataset}.csv`, stored.input, {
      actor: { type: 'USER', id: stored.userId },
    });
  }

  private count(organizationId: string, dataset: ExportDataset, range: ExportRange, filters: Record<string, string>) {
    switch (dataset) {
      case 'transactions':
        return this.exports.countTransactions(organizationId, { range, ...filters });
      case 'members':
        return this.exports.countMembers(organizationId);
      case 'vouchers':
        return this.exports.countVouchers(organizationId, range);
      case 'program-report':
        return Promise.resolve(Math.ceil((range.to.getTime() - range.from.getTime()) / DAY_MS) + 1);
      case 'audit-log':
        return this.exports.countAudit(organizationId, range, filters.action);
    }
  }

  private key(token: string) {
    return `export-link:${createHash('sha256').update(token).digest('hex')}`;
  }
}

function datasetOf(file: string): ExportDataset {
  const name = /^([a-z-]+)\.csv$/.exec(file)?.[1];
  if (!name || !(name in DATASETS))
    throw new NotFoundException(`No such export. Use one of ${EXPORT_DATASETS.map((d) => `${d}.csv`).join(', ')}`);
  return name as ExportDataset;
}

function stringsOf(input: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(Object.entries(input).filter(([, value]) => typeof value === 'string')) as Record<
    string,
    string
  >;
}

function parseFilters(dataset: ExportDataset, input: Record<string, unknown>) {
  const spec = DATASETS[dataset];
  const unknown = Object.keys(input ?? {}).filter((key) => !spec.keys.includes(key));
  if (unknown.length) throw new BadRequestException(`Unsupported filters for ${dataset}: ${unknown.join(', ')}`);
  const to = input.to === undefined ? new Date() : parseDate(input.to, 'to');
  const from = input.from === undefined ? new Date(to.getTime() - 30 * DAY_MS) : parseDate(input.from, 'from');
  if (from >= to) throw new BadRequestException('from must be before to');
  if (to.getTime() - from.getTime() > 366 * DAY_MS) throw new BadRequestException('The window can be at most 366 days');
  const filters: Record<string, string> = {};
  if (input.type !== undefined) {
    if (!TRANSACTION_TYPES.includes(input.type as string))
      throw new BadRequestException(`type must be one of ${TRANSACTION_TYPES.join(', ')}`);
    filters.type = input.type as string;
  }
  if (input.status !== undefined) {
    if (!TRANSACTION_STATUSES.includes(input.status as string))
      throw new BadRequestException(`status must be one of ${TRANSACTION_STATUSES.join(', ')}`);
    filters.status = input.status as string;
  }
  if (input.memberId !== undefined) {
    if (typeof input.memberId !== 'string' || !UUID.test(input.memberId))
      throw new BadRequestException('memberId must be a UUID');
    filters.memberId = input.memberId;
  }
  if (input.action !== undefined) {
    if (typeof input.action !== 'string' || !/^[a-z_.]{1,100}$/.test(input.action))
      throw new BadRequestException('action must be an audit action, e.g. voucher.created or voucher.');
    filters.action = input.action;
  }
  if (spec.keys.includes('from')) {
    filters.from = from.toISOString();
    filters.to = to.toISOString();
  }
  return { range: { from, to }, filters };
}

function parseDate(value: unknown, field: string): Date {
  const date = typeof value === 'string' && ISO_DATE_TIME.test(value) ? new Date(value) : new Date(NaN);
  if (Number.isNaN(date.getTime()))
    throw new BadRequestException(`${field} must be an ISO 8601 date-time with an offset or Z`);
  return date;
}
