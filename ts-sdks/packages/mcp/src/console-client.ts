import {
  OctaApiError,
  type CreditBalanceSnapshot,
  type LoyaltyTransactionPage,
  type VoucherOwnershipDto,
} from '@octap/sdk';
import type {
  ApiKeyView,
  CampaignDetailView,
  CampaignView,
  ConnectionInfo,
  ConsoleReads,
  ConsoleWrites,
  InsightReads,
  CoreClientLike,
  InvitationView,
  LevelHistoryView,
  MemberDetailView,
  MemberLevelView,
  MembershipView,
  MemberPageView,
  OrganizationView,
  ProgramView,
  RefundPolicyVersionView,
  RefundPolicyView,
  SignInOriginsView,
  StaffView,
  WebhookDeliveryView,
  WebhookEndpointView,
} from './server.js';
import type { IssuanceBudgetDto, VoucherBatchDetailDto, VoucherBatchDto, VoucherDto } from '@octap/sdk';
import { currentToolCall } from './tool-kit.js';
import type { ExportReads } from './export-tools.js';

/** Core records each tool call under these (OCT-296), and refuses an MCP request without them. */
export const MCP_TOOL_HEADER = 'X-OctaP-MCP-Tool';
export const MCP_CALL_HEADER = 'X-OctaP-MCP-Call';

/** Core's `GET /v1/console/mcp/token` answer (`McpTokenIntrospection` in `@octap/contracts`). */
export interface McpTokenIntrospection {
  active: true;
  clientId: string;
  scopes: string[];
  userId: string;
  organizationId: string;
  persona: 'BUSINESS_OWNER' | 'BUSINESS_DEVELOPER';
  resource: string;
  expiresAt: number;
}

interface RequestOptions {
  signal?: AbortSignal;
}

/** `GET /v1/console/me` with an MCP token: the identity lists only the token's organization. */
interface ConsoleMe {
  user: { fullName: string };
  organizations: Array<{ organizationId: string; name: string; slug: string; persona: string }>;
  expiresAt: string;
}

/**
 * The tools' Core client for a signed-in user (OCT-293, OCT-294): the member reads plus the console
 * reads, through the console routes of the token's own organization, with the user's MCP access
 * token. Core rechecks the token, the membership and the persona on every call, so this client
 * holds no authority itself.
 */
export function consoleCoreClient(
  apiUrl: string,
  accessToken: string,
  organizationId: string,
): CoreClientLike & ConsoleReads & InsightReads & ConsoleWrites & ExportReads {
  const root = apiUrl.replace(/\/+$/, '');
  const organization = `/v1/console/organizations/${encodeURIComponent(organizationId)}`;
  // Core refuses a request with an MCP token that names no tool call (OCT-296): reads and writes alike.
  const callHeaders = (): Record<string, string> => {
    const call = currentToolCall();
    return call ? { [MCP_TOOL_HEADER]: call.tool, [MCP_CALL_HEADER]: call.id } : {};
  };
  const get = async <T>(path: string, options?: RequestOptions): Promise<T> => {
    const response = await fetch(`${root}${path}`, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
        ...callHeaders(),
      },
      signal: options?.signal,
    });
    const body: unknown = await response.json().catch(() => null);
    if (!response.ok) throw new OctaApiError(response.status, response.statusText, body);
    return body as T;
  };
  const send = async <T>(
    method: string,
    path: string,
    body: unknown,
    headers: Record<string, string>,
    options?: RequestOptions,
  ): Promise<T> => {
    const response = await fetch(`${root}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
        ...callHeaders(),
        ...headers,
      },
      body: JSON.stringify(body),
      signal: options?.signal,
    });
    const answer: unknown = await response.json().catch(() => null);
    if (!response.ok) throw new OctaApiError(response.status, response.statusText, answer);
    return answer as T;
  };
  const confirmations = `${organization}/mcp/confirmations`;
  const member = (memberId: string) => `${organization}/members/${encodeURIComponent(memberId)}`;
  const withQuery = (path: string, query: Record<string, string | number | boolean | undefined>) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) if (value !== undefined) params.set(key, String(value));
    return params.size > 0 ? `${path}?${params}` : path;
  };

  return {
    getConnection: async (options) => {
      const me = await get<ConsoleMe>('/v1/console/me', options);
      const bound = me.organizations.find((candidate) => candidate.organizationId === organizationId);
      // Core lists only the token's organization; anything else means the token changed under us.
      if (!bound) throw new OctaApiError(401, 'Unauthorized', null);
      const detail = await get<OrganizationView>(organization, options);
      const connection: ConnectionInfo = {
        organization: { id: bound.organizationId, name: bound.name, slug: bound.slug },
        timeZone: detail.timeZone ?? null,
        currency: detail.currency ?? null,
        persona: bound.persona,
        signedInAs: me.user.fullName,
        expiresAt: me.expiresAt,
      };
      return connection;
    },
    getRefundPolicy: async (options) => get<RefundPolicyView>(`${organization}/refund-policy`, options),
    listApiKeys: async (options) => get<ApiKeyView[]>(`${organization}/api-credentials`, options),
    getOrganization: async (options) => get<OrganizationView>(organization, options),
    getSignInOrigins: async (options) => get<SignInOriginsView>(`${organization}/sign-in-origins`, options),
    findMembers: async (search, options) =>
      get<MemberPageView>(
        withQuery(`${organization}/members`, {
          q: search.q,
          status: search.status,
          levelId: search.levelId,
          limit: search.limit,
          cursor: search.cursor,
        }),
        options,
      ),
    getMember: async (memberId, options) => get<MemberDetailView>(member(memberId), options),
    consoleMembership: async (options) => get<MembershipView>(`${organization}/membership`, options),
    consoleMemberLevel: async (memberId, options) => get<MemberLevelView>(`${member(memberId)}/level`, options),
    consoleMemberLevelHistory: async (memberId, limit, options) =>
      get<LevelHistoryView>(withQuery(`${member(memberId)}/level/history`, { limit }), options),
    consoleVouchers: async (options) => get<VoucherDto[]>(`${organization}/vouchers`, options),
    consoleVoucher: async (voucherId, options) =>
      get<VoucherDto>(`${organization}/vouchers/${encodeURIComponent(voucherId)}`, options),
    consoleVoucherBatches: async (includeArchived, options) =>
      get<VoucherBatchDto[]>(
        withQuery(`${organization}/voucher-batches`, { includeArchived: includeArchived || undefined }),
        options,
      ),
    consoleVoucherBatch: async (batchId, options) =>
      get<VoucherBatchDetailDto>(`${organization}/voucher-batches/${encodeURIComponent(batchId)}`, options),
    getBudget: async (options) => get<IssuanceBudgetDto>(`${organization}/budget`, options),
    consoleWebhookEndpoints: async (options) =>
      get<WebhookEndpointView[]>(`${organization}/webhooks/endpoints`, options),
    consoleWebhookDeliveries: async (options) =>
      get<WebhookDeliveryView[]>(`${organization}/webhooks/deliveries`, options),
    getRefundPolicyHistory: async (page, options) =>
      get<RefundPolicyVersionView[]>(
        withQuery(`${organization}/refund-policy/history`, { limit: page.limit, beforeVersion: page.beforeVersion }),
        options,
      ),
    listStaff: async (options) => get<StaffView[]>(`${organization}/staff`, options),
    listInvitations: async (options) => get<InvitationView[]>(`${organization}/invitations`, options),
    consoleCampaigns: async (includeArchived, options) =>
      get<CampaignView[]>(
        withQuery(`${organization}/campaigns`, { includeArchived: includeArchived || undefined }),
        options,
      ),
    consoleCampaign: async (campaignId, options) =>
      get<CampaignDetailView>(`${organization}/campaigns/${encodeURIComponent(campaignId)}`, options),
    consoleProgram: async (options) => get<ProgramView>(`${organization}/program`, options),
    getBalance: (async (memberId: string, options?: RequestOptions) => {
      const detail = await get<{ balance: CreditBalanceSnapshot }>(member(memberId), options);
      return detail.balance;
    }) as CoreClientLike['getBalance'],
    listTransactions: async (memberId, options) => {
      return get<LoyaltyTransactionPage>(
        withQuery(`${member(memberId)}/transactions`, { limit: options?.limit, cursor: options?.cursor || undefined }),
        options,
      );
    },
    listMemberVouchers: async (memberId, options) =>
      get<VoucherOwnershipDto[]>(`${member(memberId)}/vouchers`, options),
    consoleTransactions: async (search, options) =>
      get(withQuery(`${organization}/transactions`, { ...search }), options),
    getProgramAnalytics: async (range, options) => get(withQuery(`${organization}/analytics/summary`, range), options),
    topMembers: async (query, options) =>
      get(withQuery(`${organization}/analytics/top-members`, { ...query }), options),
    memberSegment: async (query, options) =>
      get(withQuery(`${organization}/analytics/member-segments`, { ...query }), options),
    searchRequestLogs: async (query, options) => get(withQuery(`${organization}/request-logs`, { ...query }), options),
    getRequestLog: async (requestId, options) =>
      get(`${organization}/request-logs/${encodeURIComponent(requestId)}`, options),
    getApiErrors: async (filters, options) =>
      get(withQuery(`${organization}/request-logs/errors`, { ...filters }), options),
    getApiUsage: async (filters, options) =>
      get(withQuery(`${organization}/request-logs/summary`, { ...filters }), options),
    getProgramInsights: async (range, options) => get(withQuery(`${organization}/analytics/insights`, range), options),
    getVoucherPerformance: async (query, options) =>
      get(withQuery(`${organization}/analytics/vouchers`, { ...query }), options),
    getCampaignPerformance: async (range, options) =>
      get(withQuery(`${organization}/analytics/campaigns`, range), options),
    getMemberSegments: async (options) => get(`${organization}/analytics/members`, options),
    getMemberActivity: async (memberId, range, options) =>
      get(withQuery(`${organization}/analytics/members/${encodeURIComponent(memberId)}`, range), options),
    getAuditLog: async (search, options) => get(withQuery(`${organization}/audit-log`, { ...search }), options),
    listMcpToolCalls: async (search, options) =>
      get(withQuery(`${organization}/mcp-tool-calls`, { ...search }), options),
    traceKey: async (key, options) => get(withQuery(`${organization}/trace`, { key }), options),
    listEvidencePeriods: async (page, options) => get(withQuery(`${organization}/evidence`, { ...page }), options),
    verifyEvidencePeriod: async (periodId, options) =>
      get(`${organization}/evidence/${encodeURIComponent(periodId)}/verification`, options),
    createExportLink: async (request, options) => send('POST', `${organization}/exports`, request, {}, options),
    previewVoucherPlan: async (plan, options) =>
      send('POST', `${organization}/analytics/voucher-plan`, plan, {}, options),
    startExportJob: async (request, options) => send('POST', `${organization}/export-jobs`, request, {}, options),
    getExportJob: async (jobId, options) => get(`${organization}/export-jobs/${encodeURIComponent(jobId)}`, options),
    createExportJobLink: async (jobId, options) =>
      send('POST', `${organization}/export-jobs/${encodeURIComponent(jobId)}/link`, {}, {}, options),
    organizationPath: (suffix = '') => `${organization}${suffix}`,
    prepareChange: async (change, options) => send<PreparedChange>('POST', confirmations, change, {}, options),
    getChange: async (confirmationId, options) =>
      get<PreparedChange>(`${confirmations}/${encodeURIComponent(confirmationId)}`, options),
    applyChange: async (change, options) =>
      send<unknown>(change.method, change.path, change.body, { 'X-Mcp-Confirmation': change.confirmationId }, options),
  };
}

/** Core's answer to preparing a change (`McpConfirmation` in `@octap/contracts`). */
export interface PreparedChange {
  confirmationId: string;
  method: 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  path: string;
  body: Record<string, unknown>;
  summary: string;
  expiresAt: string;
}

/** Asks Core what an MCP access token is bound to. Null when Core refuses the token. */
export async function introspectToken(
  apiUrl: string,
  accessToken: string,
  signal?: AbortSignal,
): Promise<McpTokenIntrospection | null> {
  const response = await fetch(`${apiUrl.replace(/\/+$/, '')}/v1/console/mcp/token`, {
    headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
    signal,
  });
  if (response.status === 401 || response.status === 403) return null;
  if (!response.ok) throw new Error(`Core token check failed with status ${response.status}`);
  return (await response.json()) as McpTokenIntrospection;
}
