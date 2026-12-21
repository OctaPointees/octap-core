import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import type { AuditActorType, AuditLogEntry, AuditLogPage, TransactionNow } from '@octap/contracts';
import { transactionsNow } from '#domain/credits/credits.service.js';
import { CreditsRepository } from '#infra/db/repositories/credits.repository.js';
import {
  AuditRepository,
  recordPlatformRead,
  type AuditQuery,
  type AuditRow,
} from '#infra/db/repositories/audit.repository.js';
import { ConsoleAccessError, ConsoleNotFoundError } from '#infra/db/repositories/console-access.js';
import { ConsoleOrganizationsRepository } from '#infra/db/repositories/console-organizations.repository.js';

const ACTOR_TYPES: AuditActorType[] = ['USER', 'CREDENTIAL', 'SYSTEM', 'MEMBER'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** ISO 8601 date-time with an explicit offset or Z, so the server's time zone never decides. */
const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/;
const KEYS = ['limit', 'cursor', 'from', 'to', 'actorType', 'actorId', 'action', 'targetType', 'targetId'];

/**
 * Reads the organization's audit log (OCT-333). The Owner and a Business Developer read all of it,
 * read-only (role gaps, Hiếu 2026-12-21; until then a Developer read only the integration's entries,
 * OCT-433). A Developer still sees no staff email in an actor label. A System Admin reads any organization's (OCT-352), and that read is itself recorded in the log.
 */
@Injectable()
export class AuditLogService {
  constructor(
    private readonly organizations: ConsoleOrganizationsRepository,
    private readonly audit: AuditRepository,
    private readonly credits: CreditsRepository,
  ) {}

  async list(userId: string, organizationId: string, input: Record<string, unknown>): Promise<AuditLogPage> {
    const { query, limit, cursor } = parseInput(input);
    let page: Awaited<ReturnType<AuditRepository['page']>>;
    try {
      page = await this.organizations.withEditorAccess(userId, organizationId, (tx, role) =>
        this.audit.page(tx, organizationId, role === 'OWNER' ? query : developerView(query), limit, cursor),
      );
    } catch (error) {
      if (error instanceof ConsoleAccessError)
        throw new ForbiddenException(
          'Only an active Owner or Business Developer of an active organization can read its audit log',
        );
      throw error;
    }
    if (!page) throw new BadRequestException('Invalid cursor');
    return { items: await this.withTransactionsNow(organizationId, page.rows), nextCursor: page.nextCursor };
  }

  /**
   * The platform's own audit log (role gaps, 2026-12-21): what System Admins did to the platform
   * itself, such as creating or changing a license plan, newest first, with the organization log's
   * filters (`actorId` reads one admin's). System Admin only.
   */
  async listPlatformLog(userId: string, input: Record<string, unknown>): Promise<AuditLogPage> {
    const { query, limit, cursor } = parseInput(input);
    let page: Awaited<ReturnType<AuditRepository['platformPage']>>;
    try {
      page = await this.organizations.withPlatformAdmin(userId, null, (tx) =>
        this.audit.platformPage(tx, query, limit, cursor),
      );
    } catch (error) {
      if (error instanceof ConsoleAccessError) throw new ForbiddenException('System Admin access is required');
      throw error;
    }
    if (!page) throw new BadRequestException('Invalid cursor');
    return { items: page.rows.map((row) => toEntry(row)), nextCursor: page.nextCursor };
  }

  /**
   * Platform: any organization's audit log, in any status, with the same filters and paging. The
   * read is recorded in that log (`platform.audit_log.read`) in the same transaction, after the page
   * is read, so the page never shows its own read.
   */
  async listForPlatform(userId: string, organizationId: string, input: Record<string, unknown>): Promise<AuditLogPage> {
    const { query, limit, cursor } = parseInput(input);
    let page: Awaited<ReturnType<AuditRepository['page']>>;
    try {
      page = await this.organizations.withPlatformAdmin(userId, organizationId, async (tx) => {
        const read = await this.audit.page(tx, organizationId, query, limit, cursor);
        if (read) await recordPlatformRead(tx, organizationId, 'platform.audit_log.read', { filters: input });
        return read;
      });
    } catch (error) {
      if (error instanceof ConsoleAccessError) throw new ForbiddenException('System Admin access is required');
      if (error instanceof ConsoleNotFoundError) throw new NotFoundException('Organization not found');
      throw error;
    }
    if (!page) throw new BadRequestException('Invalid cursor');
    return { items: await this.withTransactionsNow(organizationId, page.rows), nextCursor: page.nextCursor };
  }

  /** The entries, each points transaction's with how it stands now (`transactionNow`). */
  private async withTransactionsNow(organizationId: string, rows: AuditRow[]): Promise<AuditLogEntry[]> {
    const ids = rows.filter((row) => row.targetType === TRANSACTION_TARGET).map((row) => row.targetId);
    const now = ids.length ? await transactionsNow(this.credits, organizationId, ids) : new Map();
    return rows.map((row) => toEntry(row, now));
  }
}

const TRANSACTION_TARGET = 'loyalty_transaction';

/** A Business Developer's query: every entry, with no staff email in the actor labels (OCT-433). */
function developerView(query: AuditQuery): AuditQuery {
  return { ...query, hideActorEmails: true };
}

function parseInput(input: Record<string, unknown>) {
  const unknown = Object.keys(input).filter((key) => !KEYS.includes(key));
  if (unknown.length) throw new BadRequestException(`Unsupported query fields: ${unknown.join(', ')}`);
  const limit = input.limit === undefined ? 50 : Number(input.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new BadRequestException('limit must be 1–100');
  const cursor = input.cursor === undefined ? undefined : input.cursor;
  if (cursor !== undefined && (typeof cursor !== 'string' || !UUID.test(cursor)))
    throw new BadRequestException('Invalid cursor');
  return { query: parseQuery(input), limit, cursor: cursor as string | undefined };
}

function parseQuery(input: Record<string, unknown>): AuditQuery {
  const query: AuditQuery = {};
  for (const key of ['from', 'to'] as const) {
    if (input[key] === undefined) continue;
    const value = input[key];
    const date = typeof value === 'string' && ISO_DATE_TIME.test(value) ? new Date(value) : new Date(NaN);
    if (Number.isNaN(date.getTime()))
      throw new BadRequestException(`${key} must be an ISO 8601 date-time with an offset or Z`);
    query[key] = date;
  }
  if (query.from && query.to && query.from >= query.to) throw new BadRequestException('from must be before to');
  if (input.actorType !== undefined) {
    if (!ACTOR_TYPES.includes(input.actorType as AuditActorType))
      throw new BadRequestException(`actorType must be one of ${ACTOR_TYPES.join(', ')}`);
    query.actorType = input.actorType as AuditActorType;
  }
  if (input.actorId !== undefined) {
    if (typeof input.actorId !== 'string' || !UUID.test(input.actorId))
      throw new BadRequestException('actorId must be a UUID');
    query.actorId = input.actorId;
  }
  for (const key of ['action', 'targetType', 'targetId'] as const) {
    const value = input[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' || !value || value.length > 100)
      throw new BadRequestException(`${key} must be 1–100 characters`);
    query[key] = value;
  }
  return query;
}

function toEntry(row: Omit<AuditRow, 'organizationId'>, now = new Map<string, TransactionNow>()): AuditLogEntry {
  return {
    id: row.id,
    occurredAt: row.occurredAt.toISOString(),
    actor: { type: row.actorType, id: row.actorId, label: row.actorLabel },
    action: row.action,
    target: { type: row.targetType, id: row.targetId },
    requestId: row.requestId,
    changes: row.changes as Record<string, unknown> | null,
    transactionNow: (row.targetType === TRANSACTION_TARGET && row.targetId && now.get(row.targetId)) || null,
  };
}
