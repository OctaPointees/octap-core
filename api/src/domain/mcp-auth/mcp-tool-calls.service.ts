import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import {
  MCP_CALL_HEADER,
  MCP_TOOL_HEADER,
  type McpTokenIntrospection,
  type McpToolCallEntry,
  type McpToolCallOutcome,
  type McpToolCallPage,
  type McpToolCallSummary,
} from '@octap/contracts';
import { ConsoleAccessError } from '#infra/db/repositories/console-access.js';
import { ConsoleOrganizationsRepository } from '#infra/db/repositories/console-organizations.repository.js';
import {
  McpToolCallsRepository,
  type McpToolCallQuery,
  type McpToolCallRow,
} from '#infra/db/repositories/mcp-tool-calls.repository.js';
import { currentRequestId } from '#observability/request-context.js';
import { McpOAuthService } from './mcp-oauth.service.js';

/** The tool call a request made with an MCP token serves (`X-OctaP-MCP-Tool`, `X-OctaP-MCP-Call`). */
export interface McpToolCallRef {
  tool: string;
  id: string;
}

/** What a confirmed write changed and how (OCT-314): the trail row's write fields. */
export interface McpToolCallWrite {
  targetType: string;
  targetId: string | null;
  confirmationId: string;
  idempotencyKey: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** An MCP tool name as `@octap/mcp` writes them (`get_member`). */
const TOOL = /^[a-z][a-z0-9_]{0,63}$/;
const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/;
const OUTCOMES: McpToolCallOutcome[] = ['SUCCESS', 'DENIED', 'ERROR'];
const KEYS = ['limit', 'cursor', 'from', 'to', 'userId', 'tool', 'outcome'];

/** 401 and 403: Core refused the caller. Any other failure, a 404 included, is an error. */
export function outcomeOf(status: number): McpToolCallOutcome {
  if (status < 400) return 'SUCCESS';
  return status === 401 || status === 403 ? 'DENIED' : 'ERROR';
}

/**
 * The per-user trail of MCP tool calls (OCT-296). `ConsoleAccessGuard` and `McpToolCallInterceptor`
 * record every request an MCP token makes, before Core answers it; an Owner reads the trail.
 */
@Injectable()
export class McpToolCallsService {
  constructor(
    private readonly calls: McpToolCallsRepository,
    private readonly organizations: ConsoleOrganizationsRepository,
    private readonly oauth: McpOAuthService,
  ) {}

  /**
   * The tool call a request names. Refuses a request that names none, so a call can't reach Core
   * without a record: the MCP server sends both headers on every request (`@octap/mcp`).
   */
  callOf(headers: Record<string, string | string[] | undefined>): McpToolCallRef {
    const call = this.namedCallOf(headers);
    if (!call)
      throw new BadRequestException(
        'A request with an MCP access token must name its tool call (X-OctaP-MCP-Tool and X-OctaP-MCP-Call)',
      );
    return call;
  }

  /** The tool call a request names, or undefined when it names none or names it wrongly. */
  namedCallOf(headers: Record<string, string | string[] | undefined>): McpToolCallRef | undefined {
    const tool = headers[MCP_TOOL_HEADER];
    const id = headers[MCP_CALL_HEADER];
    if (typeof tool !== 'string' || !TOOL.test(tool) || typeof id !== 'string' || !UUID.test(id)) return undefined;
    return { tool, id: id.toLowerCase() };
  }

  /**
   * Records one request of the call, under the token's organization. A confirmed write also sets the
   * row's write fields; each is set once, so a call's first write is the one kept.
   */
  async record(
    token: McpTokenIntrospection,
    call: McpToolCallRef,
    httpStatus: number,
    write?: McpToolCallWrite,
    durationMs = 0,
  ): Promise<void> {
    await this.calls.record({
      organizationId: token.organizationId,
      userId: token.userId,
      callId: call.id,
      clientId: token.clientId,
      persona: token.persona,
      tool: call.tool,
      outcome: outcomeOf(httpStatus),
      httpStatus,
      requestId: currentRequestId() ?? null,
      targetType: write?.targetType ?? null,
      targetId: write?.targetId ?? null,
      confirmationId: write?.confirmationId ?? null,
      idempotencyKey: write?.idempotencyKey ?? null,
      durationMs: Math.max(0, Math.round(durationMs)),
    });
  }

  /** Owner only, like the audit log: it shows what each member of the team read. */
  async list(userId: string, organizationId: string, input: Record<string, unknown>): Promise<McpToolCallPage> {
    const { query, limit, cursor } = parseInput(input);
    let page: Awaited<ReturnType<McpToolCallsRepository['page']>>;
    try {
      page = await this.organizations.withOwnerAccess(userId, organizationId, (tx) =>
        this.calls.page(tx, organizationId, query, limit, cursor),
      );
    } catch (error) {
      if (error instanceof ConsoleAccessError)
        throw new ForbiddenException('Only the active Owner of an active organization can read its MCP tool calls');
      throw error;
    }
    if (!page) throw new BadRequestException('Invalid cursor');
    return {
      items: page.rows.map((row) => toEntry(row, this.oauth.clientNameOf(row.clientId))),
      nextCursor: page.nextCursor,
    };
  }

  /**
   * How much MCP is used and how often it fails (OCT-437), Owner only like `list`. Defaults to the
   * last 30 days; at most 92 days at a time.
   */
  async summary(userId: string, organizationId: string, input: Record<string, unknown>): Promise<McpToolCallSummary> {
    const { from, to } = parseRange(input);
    try {
      const rows = await this.organizations.withOwnerAccess(userId, organizationId, (tx) =>
        this.calls.summary(tx, organizationId, from, to),
      );
      return { from: from.toISOString(), to: to.toISOString(), ...rows };
    } catch (error) {
      if (error instanceof ConsoleAccessError)
        throw new ForbiddenException('Only the active Owner of an active organization can read its MCP tool calls');
      throw error;
    }
  }
}

const DAY_MS = 86_400_000;
const SUMMARY_DEFAULT_DAYS = 30;
const SUMMARY_MAX_DAYS = 92;

function parseRange(input: Record<string, unknown>) {
  const unknown = Object.keys(input).filter((key) => key !== 'from' && key !== 'to');
  if (unknown.length) throw new BadRequestException(`Unsupported query fields: ${unknown.join(', ')}`);
  const read = (key: 'from' | 'to') => {
    const value = input[key];
    if (value === undefined) return undefined;
    const date = typeof value === 'string' && ISO_DATE_TIME.test(value) ? new Date(value) : new Date(NaN);
    if (Number.isNaN(date.getTime()))
      throw new BadRequestException(`${key} must be an ISO 8601 date-time with an offset or Z`);
    return date;
  };
  const to = read('to') ?? new Date();
  const from = read('from') ?? new Date(to.getTime() - SUMMARY_DEFAULT_DAYS * DAY_MS);
  if (from >= to) throw new BadRequestException('from must be before to');
  if (to.getTime() - from.getTime() > SUMMARY_MAX_DAYS * DAY_MS)
    throw new BadRequestException(`The range can be at most ${SUMMARY_MAX_DAYS} days`);
  return { from, to };
}

function parseInput(input: Record<string, unknown>) {
  const unknown = Object.keys(input).filter((key) => !KEYS.includes(key));
  if (unknown.length) throw new BadRequestException(`Unsupported query fields: ${unknown.join(', ')}`);
  const limit = input.limit === undefined ? 50 : Number(input.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new BadRequestException('limit must be 1–100');
  const cursor = input.cursor;
  if (cursor !== undefined && (typeof cursor !== 'string' || !UUID.test(cursor)))
    throw new BadRequestException('Invalid cursor');
  const query: McpToolCallQuery = {};
  for (const key of ['from', 'to'] as const) {
    const value = input[key];
    if (value === undefined) continue;
    const date = typeof value === 'string' && ISO_DATE_TIME.test(value) ? new Date(value) : new Date(NaN);
    if (Number.isNaN(date.getTime()))
      throw new BadRequestException(`${key} must be an ISO 8601 date-time with an offset or Z`);
    query[key] = date;
  }
  if (query.from && query.to && query.from >= query.to) throw new BadRequestException('from must be before to');
  if (input.userId !== undefined) {
    if (typeof input.userId !== 'string' || !UUID.test(input.userId))
      throw new BadRequestException('userId must be a UUID');
    query.userId = input.userId;
  }
  if (input.tool !== undefined) {
    if (typeof input.tool !== 'string' || !TOOL.test(input.tool))
      throw new BadRequestException('tool must be an MCP tool name, e.g. get_member');
    query.tool = input.tool;
  }
  if (input.outcome !== undefined) {
    if (!OUTCOMES.includes(input.outcome as McpToolCallOutcome))
      throw new BadRequestException(`outcome must be one of ${OUTCOMES.join(', ')}`);
    query.outcome = input.outcome as McpToolCallOutcome;
  }
  return { query, limit, cursor: cursor as string | undefined };
}

function toEntry(row: McpToolCallRow, clientName: string): McpToolCallEntry {
  const wrote = row.targetType ?? row.targetId ?? row.confirmationId ?? row.idempotencyKey;
  return {
    callId: row.callId,
    occurredAt: row.occurredAt.toISOString(),
    user: { id: row.userId, label: row.userLabel },
    clientId: row.clientId,
    clientName,
    persona: row.persona as McpToolCallEntry['persona'],
    tool: row.tool,
    outcome: row.outcome,
    httpStatus: row.httpStatus,
    requestId: row.requestId,
    durationMs: row.durationMs,
    write:
      wrote === null
        ? null
        : {
            targetType: row.targetType,
            targetId: row.targetId,
            confirmationId: row.confirmationId,
            idempotencyKey: row.idempotencyKey,
          },
  };
}
