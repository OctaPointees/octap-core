import type { McpServer } from '@modelcontextprotocol/server';
import type { LoyaltyTransactionDto } from '@octap/sdk';
import * as z from 'zod/v4';
import { TRANSACTION, transactionOf } from './shapes.js';
import { nullableNumber, nullableString, orNull, registerRead, type Projection } from './tool-kit.js';

interface RequestOptions {
  signal?: AbortSignal;
}

/** `GET …/transactions`: the organization's whole ledger, newest first. */
export interface TransactionSearch {
  type?: string;
  status?: string;
  memberId?: string;
  from?: string;
  to?: string;
  limit?: number;
  cursor?: string;
}

/** The request log filters every `…/request-logs` read takes (OCT-298). */
export interface RequestLogFilters {
  from?: string;
  to?: string;
  environment?: 'LIVE' | 'SANDBOX';
  category?: string;
  method?: string;
  status?: string;
  route?: string;
}

interface Stats {
  requests: number;
  succeeded: number;
  clientErrors: number;
  serverErrors: number;
  errorRate: number;
  latencyMs?: { p50?: number | null; p95?: number | null; p99?: number | null } | null;
}

interface CredentialRef {
  id: string;
  name: string;
  keyPrefix: string;
}

export interface RequestLogEntryView {
  requestId: string;
  method: string;
  route: string;
  path: string;
  statusCode: number;
  latencyMs: number;
  category: string;
  errorCode: string | null;
  errorMessage: string | null;
  credential: CredentialRef | null;
  userAgent: string | null;
  createdAt: string;
}

export interface ProgramAnalyticsView {
  from: string;
  to: string;
  circulation: { earned: number; redeemed: number; reversed: number; net: number };
  engagement: { activeMembers: number; enrolledMembers: number };
  vouchers: { claimed: number; redeemed: number; expiredUnused: number };
  dailyTrend: Array<{ start: string; earned: number; redeemed: number }>;
}

interface InsightMemberView {
  memberId: string;
  name: string | null;
  externalMemberId: string | null;
  status: string;
  balance: number;
  joinedAt: string;
}

export interface TopMembersView {
  from: string;
  to: string;
  metric: string;
  items: Array<InsightMemberView & { earned: number; redeemed: number; transactions: number }>;
}

export interface MemberSegmentView {
  from: string;
  to: string;
  segment: string;
  items: InsightMemberView[];
  page: number;
  limit: number;
  total: number;
}

export interface ApiErrorGroupView {
  method: string;
  route: string;
  statusCode: number;
  errorCode: string | null;
  errorMessage: string | null;
  count: number;
  firstSeenAt: string;
  lastSeenAt: string;
  lastRequestId: string;
}

export interface ApiUsageView {
  from: string;
  to: string;
  totals: Stats;
  byCategory: Array<Stats & { category: string }>;
  byRoute: Array<Stats & { method: string; route: string }>;
  byCredential: Array<Stats & { credential: CredentialRef | null }>;
}

type Circulation = ProgramAnalyticsView['circulation'];
type VoucherCounts = ProgramAnalyticsView['vouchers'];

export interface VoucherPerformanceView {
  voucherId: string;
  code: string;
  title: string;
  status: string;
  campaignId: string | null;
  claimed: number;
  redeemed: number;
  expiredUnused: number;
}

export interface CampaignPerformanceView {
  campaignId: string;
  name: string;
  status: string;
  startsAt: string;
  endsAt: string;
  boostedEarns: number;
  boostedPoints: number;
  vouchersClaimed: number;
  vouchersRedeemed: number;
}

export interface MemberSegmentsView {
  asOf: string;
  active: number;
  lapsing: number;
  dormant: number;
  neverTransacted: number;
  enrolled: number;
  activeDays: number;
  dormantDays: number;
}

export interface MemberActivityView {
  memberId: string;
  from: string;
  to: string;
  points: Circulation;
  lifetime: Circulation;
  transactions: { earns: number; redemptions: number };
  firstActivityAt: string | null;
  lastActivityAt: string | null;
  vouchers: { held: number; usedInWindow: number };
}

export interface ProgramInsightsView {
  from: string;
  to: string;
  previous: { from: string; to: string };
  circulation: { current: Circulation; previous: Circulation };
  activeMembers: { current: number; previous: number };
  vouchers: { current: VoucherCounts; previous: VoucherCounts };
  budget: { remaining: number; capacity: number; earnedPerDay: number; daysLeft: number | null } | null;
  expiringSoon: { days: number; vouchers: number };
  segments: MemberSegmentsView;
  topVouchers: VoucherPerformanceView[];
  signals: Array<{ code: string; value: number }>;
}

export interface AuditEntryView {
  id: string;
  occurredAt: string;
  actor: { type: string; id: string | null; label: string | null };
  action: string;
  target: { type: string; id: string | null };
  requestId: string | null;
  changes: Record<string, unknown> | null;
}

export interface AuditLogSearch {
  from?: string;
  to?: string;
  action?: string;
  actorType?: string;
  targetType?: string;
  targetId?: string;
  limit?: number;
  cursor?: string;
}

export interface McpToolCallView {
  callId: string;
  occurredAt: string;
  user: { id: string; label: string | null };
  clientId: string;
  persona: string;
  tool: string;
  outcome: string;
  httpStatus: number;
  requestId: string | null;
  durationMs?: number;
  write: {
    targetType: string | null;
    targetId: string | null;
    confirmationId: string | null;
    idempotencyKey: string | null;
  } | null;
}

export interface McpToolCallSearch {
  from?: string;
  to?: string;
  userId?: string;
  tool?: string;
  outcome?: string;
  limit?: number;
  cursor?: string;
}

/** Reads for the program and integration insight tools: the console client has them (`serve-http`). */
export interface InsightReads {
  consoleTransactions(
    search: TransactionSearch,
    options?: RequestOptions,
  ): Promise<{ items: LoyaltyTransactionDto[]; nextCursor: string | null }>;
  getProgramAnalytics(range: { from?: string; to?: string }, options?: RequestOptions): Promise<ProgramAnalyticsView>;
  topMembers(
    query: { metric?: string; from?: string; to?: string; limit?: number },
    options?: RequestOptions,
  ): Promise<TopMembersView>;
  memberSegment(
    query: { segment: string; from?: string; to?: string; page?: number; limit?: number },
    options?: RequestOptions,
  ): Promise<MemberSegmentView>;
  searchRequestLogs(
    query: RequestLogFilters & { page?: number; limit?: number },
    options?: RequestOptions,
  ): Promise<{ items: RequestLogEntryView[]; page: number; limit: number; total: number }>;
  getRequestLog(requestId: string, options?: RequestOptions): Promise<RequestLogEntryView>;
  getApiErrors(filters: RequestLogFilters, options?: RequestOptions): Promise<ApiErrorGroupView[]>;
  getApiUsage(filters: RequestLogFilters, options?: RequestOptions): Promise<ApiUsageView>;
  getProgramInsights(range: { from?: string; to?: string }, options?: RequestOptions): Promise<ProgramInsightsView>;
  getVoucherPerformance(
    query: { from?: string; to?: string; campaignId?: string; limit?: number },
    options?: RequestOptions,
  ): Promise<{ from: string; to: string; items: VoucherPerformanceView[] }>;
  getCampaignPerformance(
    range: { from?: string; to?: string },
    options?: RequestOptions,
  ): Promise<{ from: string; to: string; items: CampaignPerformanceView[] }>;
  getMemberSegments(options?: RequestOptions): Promise<MemberSegmentsView>;
  getMemberActivity(
    memberId: string,
    range: { from?: string; to?: string },
    options?: RequestOptions,
  ): Promise<MemberActivityView>;
  getAuditLog(
    search: AuditLogSearch,
    options?: RequestOptions,
  ): Promise<{ items: AuditEntryView[]; nextCursor: string | null }>;
  listMcpToolCalls(
    search: McpToolCallSearch,
    options?: RequestOptions,
  ): Promise<{ items: McpToolCallView[]; nextCursor: string | null }>;
  previewVoucherPlan(plan: VoucherPlanRequest, options?: RequestOptions): Promise<VoucherPlanView>;
  traceKey(key: string, options?: RequestOptions): Promise<TraceResultView>;
  listEvidencePeriods(
    page: { limit?: number; cursor?: string },
    options?: RequestOptions,
  ): Promise<EvidencePeriodPageView>;
  verifyEvidencePeriod(periodId: string, options?: RequestOptions): Promise<EvidenceRecomputationView>;
}

/** Where a chain write stands (`LedgerRecord` in Core). */
export interface LedgerRecordView {
  status: string;
  digest: string | null;
  confirmedAt: string | null;
}

/** One chain write of a traced fact (`TraceWrite` in Core). */
export interface TraceWriteView {
  step: string;
  record: LedgerRecordView | null;
  request: {
    requestId: string;
    method: string;
    path: string;
    statusCode: number;
    latencyMs: number;
    credential: { id: string; name: string; keyPrefix: string };
    createdAt: string;
  } | null;
  requestAbsent: string | null;
  expiredRequest: {
    requestId: string;
    credential: { id: string; name: string; keyPrefix: string };
    occurredAt: string;
  } | null;
  sealedIn: { periodId: string; periodStart: string; periodEnd: string; status: string } | null;
  sealedAbsent: string | null;
}

/** Core's `TraceResult`: one fact followed from its API call to the chain and its webhooks (T-C4). */
export type TraceResultView =
  | { status: 'NOT_FOUND'; key: string }
  | {
      status: 'CHOOSE';
      key: string;
      matchedAs: string;
      choices: Array<{ subject: { type: string; id: string }; at: string; summary: string }>;
    }
  | {
      status: 'FOUND';
      key: string;
      matchedAs: string;
      trace: {
        subject: { type: string; id: string; voucherId?: string };
        transaction: {
          id: string;
          organizationEndUserId: string;
          transactionType: string;
          pointsAmount: number;
          status: string;
          receiptReference: string | null;
          createdAt: string;
        } | null;
        voucherCopy: {
          id: string;
          voucherId: string;
          voucherTitle: string;
          serialCode: string;
          status: string;
          organizationEndUserId: string;
          claimedAt: string;
        } | null;
        ledger: TraceWriteView[];
        deliveries: Array<{
          id: string;
          endpointId: string;
          eventType: string;
          status: string;
          attemptCount: number;
          lastResponseStatus: number | null;
          createdAt: string;
        }>;
        deliveriesAbsent: string | null;
      };
    };

/** One sealed day (`EvidencePeriodSummary` in Core, OCT-77). */
export interface EvidencePeriodView {
  id: string;
  periodStart: string;
  periodEnd: string;
  ledgerCount: number;
  auditCount: number;
  voucherCount: number | null;
  status: string;
  archiveStatus: string;
}

export interface EvidencePeriodPageView {
  sealedThrough: string | null;
  periodCount: number;
  items: EvidencePeriodView[];
  nextCursor: string | null;
}

/** A sealed day's manifest: what it holds, as counts and hashes (`EvidenceManifest` in Core). */
export interface EvidenceManifestView {
  format: string;
  periodStart: string;
  periodEnd: string;
  ledger: { count: number; sha256: string };
  audit: { count: number; sha256: string };
  vouchers?: { count: number; sha256: string };
  previousManifestHash: string | null;
}

/** Core recomputes a sealed day from today's records (`EvidenceRecomputation`). */
export interface EvidenceRecomputationView {
  periodId: string;
  sealedManifest: EvidenceManifestView;
  recomputedManifest: EvidenceManifestView;
  seal: { network: string; sealObjectId: string; transactionDigest: string; sealedAt: string } | null;
  computedAt: string;
}

/** A voucher plan to check (`VoucherPlanPreviewRequest` in Core). */
export interface VoucherPlanRequest {
  voucher: {
    code?: string;
    title: string;
    description?: string;
    pointsCost: number;
    discountType: 'PERCENTAGE' | 'FIXED_AMOUNT' | 'FREE_ITEM';
    discountValue?: string;
    totalSupply?: number | null;
    perMemberLimit?: number | null;
    startsAt?: string | null;
    expiresAt?: string | null;
    validForDays?: number | null;
    campaignId?: string;
  };
  audience?: 'all' | 'active' | 'lapsing' | 'dormant' | 'never_transacted';
  budget?: string;
}

/** Core's answer to a voucher plan (`VoucherPlanPreview`). */
export interface VoucherPlanView {
  valid: boolean;
  errors: Array<{ field: string | null; message: string }>;
  warnings: Array<{ field: string | null; message: string }>;
  cost: {
    currency: string;
    maxCost: string | null;
    budget: string | null;
    fitsBudget: boolean | null;
    maxSupplyForBudget: number | null;
  };
  audience: {
    segment: string;
    members: number;
    canAffordPointsCost: number;
    activeDays: number;
    dormantDays: number;
  };
  history: {
    days: number;
    claimed: number;
    redeemed: number;
    redeemRate: number | null;
    minClaims: number;
    note: string;
  };
  estimate: { usesIfAllClaimed: number | null; costIfAllClaimed: string | null };
}

export type InsightToolName =
  | 'list_transactions'
  | 'get_program_analytics'
  | 'top_members'
  | 'list_member_segment'
  | 'search_request_logs'
  | 'get_request_log'
  | 'get_api_errors'
  | 'get_api_usage'
  | 'get_program_insights'
  | 'get_voucher_performance'
  | 'get_campaign_performance'
  | 'get_member_segments'
  | 'get_member_summary'
  | 'get_audit_log'
  | 'list_mcp_tool_calls'
  | 'preview_voucher_plan'
  | 'trace_key'
  | 'list_sealed_records'
  | 'verify_sealed_record';

/** The read each insight tool needs from the client. */
export const INSIGHT_READ: Record<InsightToolName, keyof InsightReads> = {
  list_transactions: 'consoleTransactions',
  get_program_analytics: 'getProgramAnalytics',
  top_members: 'topMembers',
  list_member_segment: 'memberSegment',
  search_request_logs: 'searchRequestLogs',
  get_request_log: 'getRequestLog',
  get_api_errors: 'getApiErrors',
  get_api_usage: 'getApiUsage',
  get_program_insights: 'getProgramInsights',
  get_voucher_performance: 'getVoucherPerformance',
  get_campaign_performance: 'getCampaignPerformance',
  get_member_segments: 'getMemberSegments',
  get_member_summary: 'getMemberActivity',
  get_audit_log: 'getAuditLog',
  list_mcp_tool_calls: 'listMcpToolCalls',
  preview_voucher_plan: 'previewVoucherPlan',
  trace_key: 'traceKey',
  list_sealed_records: 'listEvidencePeriods',
  verify_sealed_record: 'verifyEvidencePeriod',
};

export const INSIGHT_TOOLS = Object.keys(INSIGHT_READ) as InsightToolName[];

// -------------------------------------------------------------------------------------------------
// Inputs and answers: whitelisted fields only.
// -------------------------------------------------------------------------------------------------

const DATE = z
  .string()
  .datetime({ offset: true })
  .describe(
    "ISO 8601 with an offset, e.g. 2026-11-01T00:00:00+07:00. Use the organization's time zone (get_connection) for days and months",
  );
const RANGE = {
  from: DATE.optional().describe('Start; defaults to 30 days before `to`'),
  to: DATE.optional().describe('End; defaults to now'),
};
const INSIGHT_MEMBER = z.object({
  memberId: z.string(),
  name: nullableString,
  externalMemberId: nullableString,
  status: z.string(),
  balance: z.number(),
  joinedAt: z.string(),
});
const insightMemberOf = (member: InsightMemberView): z.infer<typeof INSIGHT_MEMBER> => ({
  memberId: member.memberId,
  name: orNull(member.name),
  externalMemberId: orNull(member.externalMemberId),
  status: member.status,
  balance: member.balance,
  joinedAt: member.joinedAt,
});
const LOG_FILTERS = {
  ...RANGE,
  environment: z
    .enum(['LIVE', 'SANDBOX'])
    .optional()
    .describe('Only calls made with a SANDBOX (test) key, or a LIVE key; both when left out'),
  category: z.enum(['credits', 'organizations', 'other', 'refund-policy', 'vouchers', 'webhooks']).optional(),
  method: z.enum(['GET', 'POST', 'PATCH', 'PUT', 'DELETE']).optional(),
  status: z
    .string()
    .regex(/^([1-5]\d\d|[1-5]xx|failed|succeeded)$/)
    .optional()
    .describe('An exact code (404), a class (4xx), or failed / succeeded'),
  route: z.string().max(300).optional().describe('An exact route template, e.g. /v1/credits/earn'),
};

const LATENCY = z
  .object({ p50: nullableNumber, p95: nullableNumber, p99: nullableNumber })
  .nullable()
  .describe('Milliseconds');
const STATS = {
  requests: z.number(),
  succeeded: z.number(),
  clientErrors: z.number().describe('4xx'),
  serverErrors: z.number().describe('5xx'),
  errorRate: z.number().describe('Failed share, 0 to 1'),
  latencyMs: LATENCY,
};
const API_KEY = z
  .object({ name: nullableString, keyPrefix: nullableString })
  .nullable()
  .describe('The key that called');

const REQUEST_LOG = z.object({
  requestId: z.string().describe('X-Request-Id; quote it to OctaP support'),
  method: z.string(),
  route: z.string(),
  path: z.string().describe('Only UUIDs filled in; other values stay placeholders'),
  statusCode: z.number(),
  latencyMs: z.number(),
  category: z.string(),
  errorCode: nullableString,
  errorMessage: nullableString,
  apiKey: API_KEY,
  userAgent: nullableString,
  createdAt: z.string(),
});

const statsOf = (stats: Stats) => ({
  requests: stats.requests,
  succeeded: stats.succeeded,
  clientErrors: stats.clientErrors,
  serverErrors: stats.serverErrors,
  errorRate: stats.errorRate,
  latencyMs: stats.latencyMs
    ? { p50: orNull(stats.latencyMs.p50), p95: orNull(stats.latencyMs.p95), p99: orNull(stats.latencyMs.p99) }
    : null,
});
const keyOf = (credential: CredentialRef | null | undefined) =>
  credential ? { name: orNull(credential.name), keyPrefix: orNull(credential.keyPrefix) } : null;

/** A request log row. Its full error body is left out: the code and message say what went wrong. */
function requestLogOf(entry: RequestLogEntryView): z.infer<typeof REQUEST_LOG> {
  return {
    requestId: entry.requestId,
    method: entry.method,
    route: entry.route,
    path: entry.path,
    statusCode: entry.statusCode,
    latencyMs: entry.latencyMs,
    category: entry.category,
    errorCode: orNull(entry.errorCode),
    errorMessage: orNull(entry.errorMessage),
    apiKey: keyOf(entry.credential),
    userAgent: orNull(entry.userAgent),
    createdAt: entry.createdAt,
  };
}

const definedOnly = <T extends Record<string, unknown>>(value: T) =>
  Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as Partial<T>;

/**
 * Insight reads: the organization's ledger, how the program is doing, and how its integration calls
 * the API (OCT-314 part 2). For an Owner and a Business Developer alike, as Core allows.
 */
export function registerInsightTools<Name extends string>(
  server: McpServer,
  core: Partial<InsightReads>,
  allowed: ReadonlySet<string>,
  projection?: Projection<Name>,
) {
  const has = (tool: InsightToolName) => allowed.has(tool) && typeof core[INSIGHT_READ[tool]] === 'function';
  const call = <K extends keyof InsightReads>(key: K): InsightReads[K] =>
    (core[key] as unknown as (...args: unknown[]) => unknown).bind(core) as InsightReads[K];
  const project = projection as Projection<string> | undefined;

  if (has('list_transactions')) {
    const list = call('consoleTransactions');
    registerRead(
      server,
      'list_transactions',
      {
        description:
          "The organization's points transactions across every member, newest first, a page at a time: filter " +
          'by type (EARN, REDEEM, REVERSAL, …), status (PENDING, CONFIRMED, FAILED, REVERSED), member or dates. Pass ' +
          'nextCursor back as cursor for the next page. To rank or count members, use top_members or ' +
          'list_member_segment instead of reading every page.',
        input: z
          .object({
            type: z.enum(['ADJUSTMENT', 'EARN', 'EXPIRY', 'REDEEM', 'REVERSAL', 'TRANSFER']).optional(),
            status: z.enum(['CONFIRMED', 'FAILED', 'PENDING', 'REVERSED']).optional(),
            memberId: z.string().uuid().optional().describe('From find_member'),
            from: DATE.optional().describe('Only transactions created at or after it'),
            to: DATE.optional().describe('Only transactions created before it'),
            limit: z.number().int().min(1).max(50).default(20),
            cursor: z.string().min(1).max(500).optional(),
          })
          .strict(),
        output: z.object({
          transactions: z.array(TRANSACTION.extend({ memberId: nullableString })),
          nextCursor: nullableString,
        }),
        run: async (args, signal) => {
          const page = await list(definedOnly(args), { signal });
          return {
            transactions: page.items.map((tx) => ({
              ...transactionOf(tx),
              memberId: orNull(tx.organizationEndUserId),
            })),
            nextCursor: orNull(page.nextCursor),
          };
        },
      },
      project,
    );
  }

  if (has('get_program_analytics')) {
    const summary = call('getProgramAnalytics');
    registerRead(
      server,
      'get_program_analytics',
      {
        description:
          'How the loyalty program did over a period (default: the last 30 days): points earned, redeemed and ' +
          'reversed, active versus enrolled members, vouchers claimed, redeemed and expired unused, and a daily trend.',
        input: z.object(RANGE).strict(),
        output: z.object({
          from: z.string(),
          to: z.string(),
          circulation: z.object({ earned: z.number(), redeemed: z.number(), reversed: z.number(), net: z.number() }),
          engagement: z.object({ activeMembers: z.number(), enrolledMembers: z.number() }),
          vouchers: z.object({ claimed: z.number(), redeemed: z.number(), expiredUnused: z.number() }),
          dailyTrend: z.array(z.object({ start: z.string(), earned: z.number(), redeemed: z.number() })),
        }),
        run: async (args, signal) => {
          const value = await summary(definedOnly(args), { signal });
          return {
            from: value.from,
            to: value.to,
            circulation: {
              earned: value.circulation.earned,
              redeemed: value.circulation.redeemed,
              reversed: value.circulation.reversed,
              net: value.circulation.net,
            },
            engagement: {
              activeMembers: value.engagement.activeMembers,
              enrolledMembers: value.engagement.enrolledMembers,
            },
            vouchers: {
              claimed: value.vouchers.claimed,
              redeemed: value.vouchers.redeemed,
              expiredUnused: value.vouchers.expiredUnused,
            },
            dailyTrend: value.dailyTrend.map((day) => ({
              start: day.start,
              earned: day.earned,
              redeemed: day.redeemed,
            })),
          };
        },
      },
      project,
    );
  }

  if (has('top_members')) {
    const top = call('topMembers');
    registerRead(
      server,
      'top_members',
      {
        description:
          'The members with the most of something over a period (default: the last 30 days): points earned, points ' +
          'redeemed, transactions (the most active), or balance (points held now, whatever the period). Highest first.',
        input: z
          .object({
            metric: z.enum(['earned', 'redeemed', 'transactions', 'balance']).default('transactions'),
            ...RANGE,
            limit: z.number().int().min(1).max(50).default(10),
          })
          .strict(),
        output: z.object({
          from: z.string(),
          to: z.string(),
          metric: z.string(),
          members: z.array(
            INSIGHT_MEMBER.extend({ earned: z.number(), redeemed: z.number(), transactions: z.number() }),
          ),
        }),
        run: async (args, signal) => {
          const value = await top(definedOnly(args), { signal });
          return {
            from: value.from,
            to: value.to,
            metric: value.metric,
            members: value.items.map((item) => ({
              ...insightMemberOf(item),
              earned: item.earned,
              redeemed: item.redeemed,
              transactions: item.transactions,
            })),
          };
        },
      },
      project,
    );
  }

  if (has('list_member_segment')) {
    const segment = call('memberSegment');
    registerRead(
      server,
      'list_member_segment',
      {
        description:
          'A group of members, with how many there are in total: never_redeemed (hold points and never redeemed any), ' +
          'inactive (enrolled before the period and neither earned nor redeemed in it) or new (enrolled in the ' +
          'period). The period defaults to the last 30 days; never_redeemed ignores it.',
        input: z
          .object({
            segment: z.enum(['never_redeemed', 'inactive', 'new']),
            ...RANGE,
            page: z.number().int().min(1).max(10_000).default(1),
            limit: z.number().int().min(1).max(50).default(20),
          })
          .strict(),
        output: z.object({
          from: z.string(),
          to: z.string(),
          segment: z.string(),
          members: z.array(INSIGHT_MEMBER),
          page: z.number(),
          limit: z.number(),
          total: z.number(),
        }),
        run: async (args, signal) => {
          const value = await segment({ ...definedOnly(args), segment: args.segment }, { signal });
          return {
            from: value.from,
            to: value.to,
            segment: value.segment,
            members: value.items.map(insightMemberOf),
            page: value.page,
            limit: value.limit,
            total: value.total,
          };
        },
      },
      project,
    );
  }

  if (has('search_request_logs')) {
    const search = call('searchRequestLogs');
    registerRead(
      server,
      'search_request_logs',
      {
        description:
          "The organization's API calls (from its API keys), newest first, filtered by time, category, method, " +
          'status (404, 4xx, failed…) or route. Use it to find the call behind a failure, then get_request_log.',
        input: z
          .object({
            ...LOG_FILTERS,
            page: z.number().int().min(1).default(1),
            limit: z.number().int().min(1).max(50).default(20),
          })
          .strict(),
        output: z.object({ requests: z.array(REQUEST_LOG), page: z.number(), total: z.number() }),
        run: async (args, signal) => {
          const page = await search(definedOnly(args), { signal });
          return { requests: page.items.map(requestLogOf), page: page.page, total: page.total };
        },
      },
      project,
    );
  }

  if (has('get_request_log')) {
    const detail = call('getRequestLog');
    registerRead(
      server,
      'get_request_log',
      {
        description:
          'One API call by its request id (X-Request-Id): route, status, latency, error code and message, and the ' +
          'API key that made it.',
        input: z
          .object({ requestId: z.string().min(1).max(100).describe('From search_request_logs or a response header') })
          .strict(),
        output: REQUEST_LOG,
        notFound: 'No API call with this request id in the connected organization.',
        run: async (args, signal) => requestLogOf(await detail(args.requestId, { signal })),
      },
      project,
    );
  }

  if (has('get_api_errors')) {
    const errors = call('getApiErrors');
    registerRead(
      server,
      'get_api_errors',
      {
        description:
          "The organization's failing API calls grouped by route, status and error, most frequent first, with when " +
          'each started and the last request id to look at.',
        input: z.object(LOG_FILTERS).strict(),
        output: z.object({
          errors: z.array(
            z.object({
              method: z.string(),
              route: z.string(),
              statusCode: z.number(),
              errorCode: nullableString,
              errorMessage: nullableString,
              count: z.number(),
              firstSeenAt: z.string(),
              lastSeenAt: z.string(),
              lastRequestId: z.string(),
            }),
          ),
        }),
        run: async (args, signal) => ({
          errors: (await errors(definedOnly(args), { signal })).map((group) => ({
            method: group.method,
            route: group.route,
            statusCode: group.statusCode,
            errorCode: orNull(group.errorCode),
            errorMessage: orNull(group.errorMessage),
            count: group.count,
            firstSeenAt: group.firstSeenAt,
            lastSeenAt: group.lastSeenAt,
            lastRequestId: group.lastRequestId,
          })),
        }),
      },
      project,
    );
  }

  if (has('get_api_usage')) {
    const usage = call('getApiUsage');
    registerRead(
      server,
      'get_api_usage',
      {
        description:
          "How the organization's integration uses the API over a period: request count, error rate and latency " +
          '(p50/p95/p99) in total, per category, for the 20 busiest routes, and per API key.',
        input: z.object(LOG_FILTERS).strict(),
        output: z.object({
          from: z.string(),
          to: z.string(),
          totals: z.object(STATS),
          byCategory: z.array(z.object({ category: z.string(), ...STATS })),
          byRoute: z.array(z.object({ method: z.string(), route: z.string(), ...STATS })),
          byApiKey: z.array(z.object({ apiKey: API_KEY, ...STATS })),
        }),
        run: async (args, signal) => {
          const value = await usage(definedOnly(args), { signal });
          return {
            from: value.from,
            to: value.to,
            totals: statsOf(value.totals),
            byCategory: value.byCategory.map((row) => ({ category: row.category, ...statsOf(row) })),
            byRoute: value.byRoute.map((row) => ({ method: row.method, route: row.route, ...statsOf(row) })),
            byApiKey: value.byCredential.map((row) => ({ apiKey: keyOf(row.credential), ...statsOf(row) })),
          };
        },
      },
      project,
    );
  }

  const CIRCULATION = z.object({ earned: z.number(), redeemed: z.number(), reversed: z.number(), net: z.number() });
  const VOUCHER_COUNTS = z.object({ claimed: z.number(), redeemed: z.number(), expiredUnused: z.number() });
  const VOUCHER_ROW = z.object({
    voucherId: z.string(),
    code: z.string(),
    title: z.string(),
    status: z.string(),
    campaignId: nullableString,
    claimed: z.number(),
    redeemed: z.number(),
    expiredUnused: z.number(),
  });
  const SEGMENTS = z.object({
    asOf: z.string(),
    active: z.number().describe('Last earn or redemption within activeDays'),
    lapsing: z.number().describe('Last one between activeDays and dormantDays ago: worth a nudge'),
    dormant: z.number().describe('Last one more than dormantDays ago'),
    neverTransacted: z.number(),
    enrolled: z.number(),
    activeDays: z.number(),
    dormantDays: z.number(),
  });
  const circulationOf = (value: Circulation) => ({
    earned: value.earned,
    redeemed: value.redeemed,
    reversed: value.reversed,
    net: value.net,
  });
  const countsOf = (value: VoucherCounts) => ({
    claimed: value.claimed,
    redeemed: value.redeemed,
    expiredUnused: value.expiredUnused,
  });
  const voucherRowOf = (row: VoucherPerformanceView) => ({
    voucherId: row.voucherId,
    code: row.code,
    title: row.title,
    status: row.status,
    campaignId: orNull(row.campaignId),
    claimed: row.claimed,
    redeemed: row.redeemed,
    expiredUnused: row.expiredUnused,
  });
  const segmentsOf = (value: MemberSegmentsView) => ({
    asOf: value.asOf,
    active: value.active,
    lapsing: value.lapsing,
    dormant: value.dormant,
    neverTransacted: value.neverTransacted,
    enrolled: value.enrolled,
    activeDays: value.activeDays,
    dormantDays: value.dormantDays,
  });

  if (has('get_program_insights')) {
    const insights = call('getProgramInsights');
    registerRead(
      server,
      'get_program_insights',
      {
        description:
          'Start here for "how are we doing?": one call compares a period (default the last 30 days) with the ' +
          'one before it (points, active members, vouchers), says how many days the issuance budget lasts at ' +
          "this pace, how many vouchers expire unused within 7 days, members' segments, the top vouchers, and " +
          'signals Core noticed (EARN_DOWN/EARN_UP in %, BUDGET_LOW in days, REVERSALS_HIGH in % of earned, ' +
          'VOUCHERS_EXPIRING, MEMBERS_LAPSING). Explain the signals with these numbers; do not page through lists.',
        input: z.object(RANGE).strict(),
        output: z.object({
          from: z.string(),
          to: z.string(),
          previous: z.object({ from: z.string(), to: z.string() }),
          circulation: z.object({ current: CIRCULATION, previous: CIRCULATION }),
          activeMembers: z.object({ current: z.number(), previous: z.number() }),
          vouchers: z.object({ current: VOUCHER_COUNTS, previous: VOUCHER_COUNTS }),
          budget: z
            .object({
              remaining: z.number(),
              capacity: z.number(),
              earnedPerDay: z.number(),
              daysLeft: nullableNumber,
            })
            .nullable()
            .describe('Null when the chain cannot be read right now'),
          expiringSoon: z.object({ days: z.number(), vouchers: z.number() }),
          segments: SEGMENTS,
          topVouchers: z.array(VOUCHER_ROW),
          signals: z.array(z.object({ code: z.string(), value: z.number() })),
        }),
        run: async (args, signal) => {
          const value = await insights(definedOnly(args), { signal });
          return {
            from: value.from,
            to: value.to,
            previous: { from: value.previous.from, to: value.previous.to },
            circulation: {
              current: circulationOf(value.circulation.current),
              previous: circulationOf(value.circulation.previous),
            },
            activeMembers: { current: value.activeMembers.current, previous: value.activeMembers.previous },
            vouchers: { current: countsOf(value.vouchers.current), previous: countsOf(value.vouchers.previous) },
            budget: value.budget
              ? {
                  remaining: value.budget.remaining,
                  capacity: value.budget.capacity,
                  earnedPerDay: value.budget.earnedPerDay,
                  daysLeft: orNull(value.budget.daysLeft),
                }
              : null,
            expiringSoon: { days: value.expiringSoon.days, vouchers: value.expiringSoon.vouchers },
            segments: segmentsOf(value.segments),
            topVouchers: value.topVouchers.map(voucherRowOf),
            signals: value.signals.map((item) => ({ code: item.code, value: item.value })),
          };
        },
      },
      project,
    );
  }

  if (has('get_voucher_performance')) {
    const performance = call('getVoucherPerformance');
    registerRead(
      server,
      'get_voucher_performance',
      {
        description:
          'How each voucher did over a period (default the last 30 days): claimed, redeemed and expired unused, ' +
          "most claimed first; only vouchers with any of them. Optionally one campaign's vouchers.",
        input: z
          .object({
            ...RANGE,
            campaignId: z.string().uuid().optional().describe('From list_campaigns'),
            limit: z.number().int().min(1).max(100).default(20),
          })
          .strict(),
        output: z.object({ from: z.string(), to: z.string(), vouchers: z.array(VOUCHER_ROW) }),
        run: async (args, signal) => {
          const value = await performance(definedOnly(args), { signal });
          return { from: value.from, to: value.to, vouchers: value.items.map(voucherRowOf) };
        },
      },
      project,
    );
  }

  if (has('preview_voucher_plan')) {
    const preview = call('previewVoucherPlan');
    const ISSUE = z.object({ field: z.string().nullable(), message: z.string() });
    const MONEY = z
      .string()
      .regex(/^\d{1,13}(\.\d{1,2})?$/)
      .describe("An amount in the organization's currency as a decimal string, e.g. 50000");
    registerRead(
      server,
      'preview_voucher_plan',
      {
        description:
          'Check a voucher plan before anyone creates it. Core answers whether it would accept the voucher ' +
          '(every rule it breaks, in `errors`), the most it can cost in discounts (`cost.maxCost`: a hard cap, ' +
          'only for FIXED_AMOUNT with a totalSupply) against an optional `budget`, how many members are in the ' +
          'target group and can already pay the points price, and estimates from the organization history ' +
          '(how many vouchers get used). Creates nothing. Plan with it: draft, preview, fix every error, preview ' +
          'again, then present the plan. Say which figures are certain (the cap) and which are estimates. A ' +
          'voucher cannot be limited to a group: any active member can claim it; the group says whom to tell.',
        input: z
          .object({
            voucher: z
              .object({
                code: z.string().optional().describe('Optional while planning; creating needs a unique code'),
                title: z.string(),
                description: z.string().optional(),
                pointsCost: z.number().int().min(0).describe('Points a member pays to claim it; 0 for free'),
                discountType: z.enum(['PERCENTAGE', 'FIXED_AMOUNT', 'FREE_ITEM']),
                discountValue: z
                  .string()
                  .optional()
                  .describe('Amount off in the organization currency, or the percentage, as a decimal string'),
                totalSupply: z
                  .number()
                  .int()
                  .min(1)
                  .nullable()
                  .optional()
                  .describe('How many exist; omit for unlimited'),
                perMemberLimit: z.number().int().min(1).nullable().optional(),
                startsAt: DATE.nullable().optional().describe('When claims open; defaults to now'),
                expiresAt: DATE.nullable().optional().describe('When claims close; at least 24 hours after it opens'),
                validForDays: z.number().int().min(1).max(3650).nullable().optional(),
                campaignId: z.string().uuid().optional().describe('From list_campaigns'),
              })
              .strict(),
            audience: z
              .enum(['all', 'active', 'lapsing', 'dormant', 'never_transacted'])
              .default('all')
              .describe(
                'Who the plan is for, by last activity: active (30 days), lapsing (30-90 days), dormant (over 90), never_transacted',
              ),
            budget: MONEY.optional().describe('The most to give away in discounts, e.g. 10000000'),
          })
          .strict(),
        output: z.object({
          valid: z.boolean(),
          errors: z.array(ISSUE),
          warnings: z.array(ISSUE),
          cost: z.object({
            currency: z.string(),
            maxCost: z.string().nullable(),
            budget: z.string().nullable(),
            fitsBudget: z.boolean().nullable(),
            maxSupplyForBudget: z.number().nullable(),
          }),
          audience: z.object({
            segment: z.string(),
            members: z.number(),
            canAffordPointsCost: z.number(),
            activeDays: z.number(),
            dormantDays: z.number(),
          }),
          history: z.object({
            days: z.number(),
            claimed: z.number(),
            redeemed: z.number(),
            redeemRate: z.number().nullable(),
            minClaims: z.number(),
            note: z.string(),
          }),
          estimate: z.object({ usesIfAllClaimed: z.number().nullable(), costIfAllClaimed: z.string().nullable() }),
        }),
        run: async (args, signal) => {
          const value = await preview(args as VoucherPlanRequest, { signal });
          return {
            valid: value.valid,
            errors: value.errors,
            warnings: value.warnings,
            cost: value.cost,
            audience: value.audience,
            history: value.history,
            estimate: value.estimate,
          };
        },
      },
      project,
    );
  }

  if (has('get_campaign_performance')) {
    const performance = call('getCampaignPerformance');
    registerRead(
      server,
      'get_campaign_performance',
      {
        description:
          'What each campaign running during a period (default the last 30 days) did in it: earns its ' +
          'multiplier boosted and the points they credited, and its vouchers claimed and redeemed.',
        input: z.object(RANGE).strict(),
        output: z.object({
          from: z.string(),
          to: z.string(),
          campaigns: z.array(
            z.object({
              campaignId: z.string(),
              name: z.string(),
              status: z.string(),
              startsAt: z.string(),
              endsAt: z.string(),
              boostedEarns: z.number(),
              boostedPoints: z.number(),
              vouchersClaimed: z.number(),
              vouchersRedeemed: z.number(),
            }),
          ),
        }),
        run: async (args, signal) => {
          const value = await performance(definedOnly(args), { signal });
          return {
            from: value.from,
            to: value.to,
            campaigns: value.items.map((row) => ({
              campaignId: row.campaignId,
              name: row.name,
              status: row.status,
              startsAt: row.startsAt,
              endsAt: row.endsAt,
              boostedEarns: row.boostedEarns,
              boostedPoints: row.boostedPoints,
              vouchersClaimed: row.vouchersClaimed,
              vouchersRedeemed: row.vouchersRedeemed,
            })),
          };
        },
      },
      project,
    );
  }

  if (has('get_member_segments')) {
    const segments = call('getMemberSegments');
    registerRead(
      server,
      'get_member_segments',
      {
        description:
          'How many members are active, lapsing, dormant or have never earned or redeemed, by their last ' +
          'confirmed earn or redemption. Use it to size a re-engagement campaign.',
        input: z.object({}).strict(),
        output: SEGMENTS,
        run: async (_args, signal) => segmentsOf(await segments({ signal })),
      },
      project,
    );
  }

  if (has('get_member_summary')) {
    const activity = call('getMemberActivity');
    registerRead(
      server,
      'get_member_summary',
      {
        description:
          "One member's totals in one call: points earned, redeemed, reversed and net over a period (default the " +
          'last 30 days), how many earns and redemptions, their first and last activity ever, and vouchers held ' +
          'and used. Use it for any total or "how active is this member" question instead of paging through ' +
          'list_member_transactions. Confirmed transactions only: a pending earn is in the list but not here yet.',
        input: z.object({ memberId: z.string().uuid().describe('From find_member'), ...RANGE }).strict(),
        output: z.object({
          memberId: z.string(),
          from: z.string(),
          to: z.string(),
          points: CIRCULATION.describe('In the period'),
          lifetime: CIRCULATION.describe('Since they joined'),
          transactions: z.object({ earns: z.number(), redemptions: z.number() }).describe('In the period'),
          firstActivityAt: nullableString,
          lastActivityAt: nullableString,
          vouchers: z.object({ held: z.number(), usedInWindow: z.number() }),
        }),
        notFound: 'No member with this id in the connected organization.',
        run: async ({ memberId, ...range }, signal) => {
          const value = await activity(memberId, definedOnly(range), { signal });
          return {
            memberId: value.memberId,
            from: value.from,
            to: value.to,
            points: circulationOf(value.points),
            lifetime: circulationOf(value.lifetime),
            transactions: { earns: value.transactions.earns, redemptions: value.transactions.redemptions },
            firstActivityAt: orNull(value.firstActivityAt),
            lastActivityAt: orNull(value.lastActivityAt),
            vouchers: { held: value.vouchers.held, usedInWindow: value.vouchers.usedInWindow },
          };
        },
      },
      project,
    );
  }

  if (has('get_audit_log')) {
    const audit = call('getAuditLog');
    registerRead(
      server,
      'get_audit_log',
      {
        description:
          "The organization's audit log, newest first: who (a user, an API key or OctaP) did what to which " +
          'target, and when. Filter by time, action (exact, or a prefix ending in ".", e.g. "voucher."), actor ' +
          'type or target. The Owner reads every entry; a Business Developer only API key and webhook entries ' +
          '(targetType api_key, webhook_endpoint, webhook_delivery). Pass nextCursor back as cursor for the next page.',
        input: z
          .object({
            ...RANGE,
            action: z.string().min(1).max(100).optional(),
            actorType: z.enum(['USER', 'CREDENTIAL', 'SYSTEM']).optional(),
            targetType: z.string().min(1).max(50).optional(),
            targetId: z.string().min(1).max(100).optional(),
            limit: z.number().int().min(1).max(50).default(20),
            cursor: z.string().min(1).max(500).optional(),
          })
          .strict(),
        output: z.object({
          entries: z.array(
            z.object({
              occurredAt: z.string(),
              actor: z.object({ type: z.string(), label: nullableString }),
              action: z.string(),
              target: z.object({ type: z.string(), id: nullableString }),
              requestId: nullableString,
              changes: z.record(z.string(), z.unknown()).nullable(),
            }),
          ),
          nextCursor: nullableString,
        }),
        run: async (args, signal) => {
          const page = await audit(definedOnly(args), { signal });
          return {
            entries: page.items.map((entry) => ({
              occurredAt: entry.occurredAt,
              actor: { type: entry.actor.type, label: orNull(entry.actor.label) },
              action: entry.action,
              target: { type: entry.target.type, id: orNull(entry.target.id) },
              requestId: orNull(entry.requestId),
              changes: entry.changes ?? null,
            })),
            nextCursor: orNull(page.nextCursor),
          };
        },
      },
      project,
    );
  }

  if (has('list_mcp_tool_calls')) {
    const calls = call('listMcpToolCalls');
    registerRead(
      server,
      'list_mcp_tool_calls',
      {
        description:
          'What AI assistants did in this organization, newest first: each tool call with who made it, the tool, ' +
          'the outcome (SUCCESS, DENIED, ERROR) and, for a confirmed change, what it changed. Never arguments or ' +
          'results. Owner only. Pass nextCursor back as cursor for the next page.',
        input: z
          .object({
            ...RANGE,
            userId: z.string().uuid().optional(),
            tool: z
              .string()
              .regex(/^[a-z][a-z0-9_]{0,63}$/)
              .optional(),
            outcome: z.enum(['SUCCESS', 'DENIED', 'ERROR']).optional(),
            limit: z.number().int().min(1).max(50).default(20),
            cursor: z.string().min(1).max(500).optional(),
          })
          .strict(),
        output: z.object({
          calls: z.array(
            z.object({
              occurredAt: z.string(),
              user: nullableString,
              tool: z.string(),
              outcome: z.string(),
              httpStatus: z.number(),
              coreMs: nullableNumber.describe(
                "Core's own time on the call; long gaps between calls are the host and the model",
              ),
              changed: z.object({ targetType: nullableString, targetId: nullableString }).nullable(),
            }),
          ),
          nextCursor: nullableString,
        }),
        run: async (args, signal) => {
          const page = await calls(definedOnly(args), { signal });
          return {
            calls: page.items.map((item) => ({
              occurredAt: item.occurredAt,
              user: orNull(item.user.label),
              tool: item.tool,
              outcome: item.outcome,
              httpStatus: item.httpStatus,
              coreMs: orNull(item.durationMs),
              changed: item.write
                ? { targetType: orNull(item.write.targetType), targetId: orNull(item.write.targetId) }
                : null,
            })),
            nextCursor: orNull(page.nextCursor),
          };
        },
      },
      project,
    );
  }

  if (has('trace_key')) {
    const trace = call('traceKey');
    const credential = z.object({ name: z.string(), keyPrefix: z.string() });
    registerRead(
      server,
      'trace_key',
      {
        description:
          'Follow one business fact from the API call that made it to the Sui chain and to its webhooks (Trace). ' +
          'The key may be a request id, a transaction id, a voucher copy id, a voucher serial, a Sui digest or the ' +
          "business's order reference; the first kind that matches wins. Answers FOUND with the fact, each chain " +
          'write (its step, chain status and digest, the API call and key behind it or why there is none, and the ' +
          'sealed day it is in or why not yet) and every webhook delivery; CHOOSE when the key matched several ' +
          'facts (call again with the id of the one you want); or NOT_FOUND, also for a key of another ' +
          'organization. Owner and Business Developer. Use it for "did this earn reach the chain?", "which key ' +
          'made this claim?" or "was the webhook for this order sent?".',
        input: z.object({ key: z.string().trim().min(1).max(200) }).strict(),
        output: z.object({
          status: z.enum(['FOUND', 'CHOOSE', 'NOT_FOUND']),
          key: z.string(),
          matchedAs: nullableString,
          choices: z.array(z.object({ type: z.string(), id: z.string(), at: z.string(), summary: z.string() })),
          fact: z
            .object({
              type: z.string(),
              id: z.string(),
              memberId: z.string(),
              kind: z.string().describe('The transaction type, or the voucher title for a voucher copy'),
              status: z.string(),
              points: nullableNumber,
              serial: nullableString,
              orderReference: nullableString,
              at: z.string(),
            })
            .nullable(),
          writes: z.array(
            z.object({
              step: z.string(),
              chain: z.object({ status: z.string(), digest: nullableString, confirmedAt: nullableString }).nullable(),
              call: z
                .object({
                  requestId: z.string(),
                  method: nullableString,
                  path: nullableString,
                  statusCode: nullableNumber,
                  key: credential,
                  at: z.string(),
                })
                .nullable(),
              noCallBecause: nullableString.describe(
                'CONSOLE, MCP (an AI app made it with a console tool call), PORTAL, WORKER, EXPIRED (past the 30-day request log; the key is still named) or NOT_LOGGED',
              ),
              sealedIn: z
                .object({ periodId: z.string(), periodStart: z.string(), periodEnd: z.string(), status: z.string() })
                .nullable(),
              notSealedBecause: nullableString.describe('NOT_CONFIRMED, NOT_SEALED_YET or NOT_IN_LEDGER'),
            }),
          ),
          webhooks: z.array(
            z.object({
              eventType: z.string(),
              status: z.string(),
              attempts: z.number(),
              lastResponseStatus: nullableNumber,
              at: z.string(),
            }),
          ),
          noWebhooksBecause: nullableString,
        }),
        run: async ({ key }, signal) => {
          const answer = await trace(key, { signal });
          const base = { status: answer.status, key: answer.key, matchedAs: null, choices: [], fact: null };
          const empty = { writes: [], webhooks: [], noWebhooksBecause: null };
          if (answer.status === 'NOT_FOUND') return { ...base, ...empty };
          if (answer.status === 'CHOOSE')
            return {
              ...base,
              ...empty,
              matchedAs: answer.matchedAs,
              choices: answer.choices.map((choice) => ({
                type: choice.subject.type,
                id: choice.subject.id,
                at: choice.at,
                summary: choice.summary,
              })),
            };
          const { transaction, voucherCopy, subject } = answer.trace;
          return {
            ...base,
            matchedAs: answer.matchedAs,
            fact: transaction
              ? {
                  type: subject.type,
                  id: transaction.id,
                  memberId: transaction.organizationEndUserId,
                  kind: transaction.transactionType,
                  status: transaction.status,
                  points: orNull(transaction.pointsAmount),
                  serial: null,
                  orderReference: orNull(transaction.receiptReference),
                  at: transaction.createdAt,
                }
              : voucherCopy
                ? {
                    type: subject.type,
                    id: voucherCopy.id,
                    memberId: voucherCopy.organizationEndUserId,
                    kind: voucherCopy.voucherTitle,
                    status: voucherCopy.status,
                    points: null,
                    serial: voucherCopy.serialCode,
                    orderReference: null,
                    at: voucherCopy.claimedAt,
                  }
                : null,
            writes: answer.trace.ledger.map((write) => ({
              step: write.step,
              chain: write.record
                ? {
                    status: write.record.status,
                    digest: orNull(write.record.digest),
                    confirmedAt: orNull(write.record.confirmedAt),
                  }
                : null,
              call: write.request
                ? {
                    requestId: write.request.requestId,
                    method: write.request.method,
                    path: write.request.path,
                    statusCode: write.request.statusCode,
                    key: { name: write.request.credential.name, keyPrefix: write.request.credential.keyPrefix },
                    at: write.request.createdAt,
                  }
                : write.expiredRequest
                  ? {
                      requestId: write.expiredRequest.requestId,
                      method: null,
                      path: null,
                      statusCode: null,
                      key: {
                        name: write.expiredRequest.credential.name,
                        keyPrefix: write.expiredRequest.credential.keyPrefix,
                      },
                      at: write.expiredRequest.occurredAt,
                    }
                  : null,
              noCallBecause: orNull(write.requestAbsent),
              sealedIn: write.sealedIn
                ? {
                    periodId: write.sealedIn.periodId,
                    periodStart: write.sealedIn.periodStart,
                    periodEnd: write.sealedIn.periodEnd,
                    status: write.sealedIn.status,
                  }
                : null,
              notSealedBecause: orNull(write.sealedAbsent),
            })),
            webhooks: answer.trace.deliveries.map((delivery) => ({
              eventType: delivery.eventType,
              status: delivery.status,
              attempts: delivery.attemptCount,
              lastResponseStatus: orNull(delivery.lastResponseStatus),
              at: delivery.createdAt,
            })),
            noWebhooksBecause: orNull(answer.trace.deliveriesAbsent),
          };
        },
      },
      project,
    );
  }

  if (has('list_sealed_records')) {
    const periods = call('listEvidencePeriods');
    registerRead(
      server,
      'list_sealed_records',
      {
        description:
          "The organization's sealed records, newest first: each day OctaP sealed on the Sui chain, with how many " +
          'points transactions, audit entries and voucher writes it holds, whether the seal is done (SEALING, SEALED) ' +
          'and whether it is archived on Walrus. sealedThrough is the end of the newest sealed day. Owner only. ' +
          'Pass nextCursor back as cursor for the next page; verify_sealed_record checks one day.',
        input: z
          .object({
            limit: z.number().int().min(1).max(50).default(20),
            cursor: z.string().min(1).max(500).optional(),
          })
          .strict(),
        output: z.object({
          sealedThrough: nullableString,
          periodCount: z.number(),
          days: z.array(
            z.object({
              periodId: z.string(),
              periodStart: z.string(),
              periodEnd: z.string(),
              transactions: z.number(),
              auditEntries: z.number(),
              voucherWrites: nullableNumber.describe('Null for a day sealed before voucher writes were (format v1)'),
              status: z.string(),
              archive: z.string(),
            }),
          ),
          nextCursor: nullableString,
        }),
        run: async (args, signal) => {
          const page = await periods(definedOnly(args), { signal });
          return {
            sealedThrough: orNull(page.sealedThrough),
            periodCount: page.periodCount,
            days: page.items.map((item) => ({
              periodId: item.id,
              periodStart: item.periodStart,
              periodEnd: item.periodEnd,
              transactions: item.ledgerCount,
              auditEntries: item.auditCount,
              voucherWrites: orNull(item.voucherCount),
              status: item.status,
              archive: item.archiveStatus,
            })),
            nextCursor: orNull(page.nextCursor),
          };
        },
      },
      project,
    );
  }

  if (has('verify_sealed_record')) {
    const verify = call('verifyEvidencePeriod');
    const counts = z.object({ transactions: z.number(), auditEntries: z.number(), voucherWrites: nullableNumber });
    const countsOf = (manifest: EvidenceManifestView) => ({
      transactions: manifest.ledger.count,
      auditEntries: manifest.audit.count,
      voucherWrites: manifest.vouchers?.count ?? null,
    });
    const sameSections = (a: EvidenceManifestView, b: EvidenceManifestView) =>
      a.ledger.sha256 === b.ledger.sha256 &&
      a.audit.sha256 === b.audit.sha256 &&
      (a.vouchers?.sha256 ?? null) === (b.vouchers?.sha256 ?? null) &&
      a.previousManifestHash === b.previousManifestHash;
    registerRead(
      server,
      'verify_sealed_record',
      {
        description:
          "Check one sealed day against OctaP's record of its seal: Core recomputes the day from the records it " +
          'holds today and compares it with the copy of the sealed manifest Core stored when it sealed the day. ' +
          "Nothing is read from the Sui chain here, so the answer rests on OctaP's word. matches is true when " +
          'every section hash is the same, so nothing in that day changed since; false names which sections ' +
          'differ. Also gives the seal transaction on Sui: anyone can look it up, or run @octap/verify (the ' +
          "console's Verify button), to check the day against the chain without trusting OctaP. Say so when " +
          'the user needs proof. Owner only. Take periodId from list_sealed_records, or from a trace_key write.',
        input: z.object({ periodId: z.string().uuid() }).strict(),
        output: z.object({
          periodId: z.string(),
          matches: z.boolean(),
          differs: z.array(z.enum(['transactions', 'auditEntries', 'voucherWrites', 'chain'])),
          sealed: counts,
          recomputed: counts,
          seal: z.object({ network: z.string(), transactionDigest: z.string(), sealedAt: z.string() }).nullable(),
          computedAt: z.string(),
        }),
        run: async ({ periodId }, signal) => {
          const check = await verify(periodId, { signal });
          const sealed = check.sealedManifest;
          const now = check.recomputedManifest;
          const differs: Array<'transactions' | 'auditEntries' | 'voucherWrites' | 'chain'> = [];
          if (sealed.ledger.sha256 !== now.ledger.sha256) differs.push('transactions');
          if (sealed.audit.sha256 !== now.audit.sha256) differs.push('auditEntries');
          if ((sealed.vouchers?.sha256 ?? null) !== (now.vouchers?.sha256 ?? null)) differs.push('voucherWrites');
          if (sealed.previousManifestHash !== now.previousManifestHash) differs.push('chain');
          return {
            periodId: check.periodId,
            matches: sameSections(sealed, now),
            differs,
            sealed: countsOf(sealed),
            recomputed: countsOf(now),
            seal: check.seal
              ? {
                  network: check.seal.network,
                  transactionDigest: check.seal.transactionDigest,
                  sealedAt: check.seal.sealedAt,
                }
              : null,
            computedAt: check.computedAt,
          };
        },
      },
      project,
    );
  }
}
