import type { McpServer } from '@modelcontextprotocol/server';
import type {
  CreditBalanceSnapshot,
  IssuanceBudgetDto,
  LoyaltyTransactionPage,
  VoucherBatchDetailDto,
  VoucherBatchDto,
  VoucherDto,
  VoucherOwnershipDto,
} from '@octap/sdk';
import * as z from 'zod/v4';
import { BALANCE, OWNERSHIP, TRANSACTION, balanceOf, ownershipOf, transactionOf } from './shapes.js';
import {
  isOctaApiError,
  isoInZone,
  nullableNumber,
  nullableString,
  orNull,
  registerRead,
  type Projection,
} from './tool-kit.js';

interface RequestOptions {
  signal?: AbortSignal;
}

// -------------------------------------------------------------------------------------------------
// What Core's console routes answer (only the fields the tools read)
// -------------------------------------------------------------------------------------------------

/** Who this MCP session acts as, from Core's `GET /v1/console/me` for the session's token. */
export interface ConnectionInfo {
  organization: { id: string; name: string; slug: string };
  /** The organization's IANA time zone and currency; null from a Core that doesn't send them yet. */
  timeZone: string | null;
  currency: string | null;
  persona: string;
  signedInAs: string;
  expiresAt: string;
}

/** `GET …/sign-in-origins` (`SignInOriginsDto` in `@octap/contracts`): the pages allowed to receive a customer's sign-in. */
export interface SignInOriginsView {
  origins: string[];
}

/** The organization's current voucher refund policy (`VoucherRefundPolicyDto` in `@octap/contracts`). */
export interface RefundPolicyView {
  version: number;
  allowUnused: boolean;
  allowExpired: boolean;
  allowRedeemed: boolean;
  restockUnused: boolean;
  refundWindowDays: number | null;
  reason?: string;
  createdAt?: string | null;
}

/** An API key as the console lists it (`ConsoleCredential`). Core never returns the key or its hash. */
export interface ApiKeyView {
  /** For the write tools to reach the key; the read tools never show it. */
  id?: string;
  name: string;
  keyPrefix: string;
  scopes: string[];
  status: string;
  /** `LIVE` or `SANDBOX` (OCT-297). */
  environment?: string;
  createdAt: string;
  lastUsedAt: string | null;
}

/** `GET …/organizations/:id` (the console's organization detail). */
export interface OrganizationView {
  id: string;
  name: string;
  slug: string;
  legalName?: string | null;
  organizationType?: string | null;
  status?: string | null;
  voucherApprovalRequired?: boolean | null;
  logoUrl?: string | null;
  timeZone?: string | null;
  currency?: string | null;
}

/** A customer's membership level as Core reads it (OCT-408): `MembershipCustomerLevel`. */
export interface CustomerLevelView {
  id: string;
  name: string;
  /** AUTOMATIC (by the rule), MANUAL (set by the Owner) or OWN_CODE (sent by the merchant's server). */
  source: string;
  reachedAt?: string | null;
  multiplierBps: number;
}

/** A member as the console's member directory lists it (`MemberProfile`). */
export interface MemberProfileView {
  id: string;
  displayName?: string | null;
  email?: string | null;
  phoneNumber?: string | null;
  status?: string | null;
  joinedAt?: string | null;
  /** `null`: no level, or the organization's levels are off. */
  level?: CustomerLevelView | null;
}

/** The organization's membership levels (`MembershipSettingsDto`, OCT-408/411). */
export interface MembershipView {
  mode: string;
  rule: string | null;
  downgrade: string;
  levels: { id: string; name: string; target: number | null; multiplierBps: number; customers: number }[];
}

/** One customer's level and how far they are from the next one (`MembershipProgressDto`). */
export interface MemberLevelView {
  mode: string;
  level: CustomerLevelView | null;
  progress: {
    rule: string;
    total: number;
    countedSince: string | null;
    next: { id: string; name: string; target: number; remaining: number; multiplierBps: number } | null;
    nextDownCheckAt: string | null;
  } | null;
}

/** A customer's level changes, newest first (`MembershipHistoryPage`). */
export interface LevelHistoryView {
  items: {
    id: string;
    from: { id: string; name: string } | null;
    to: { id: string; name: string } | null;
    cause: string;
    actorType: string;
    reason: string | null;
    rule: { rule: string; total: number; target: number | null; reversedTransactionId?: string } | null;
    createdAt: string;
  }[];
  nextCursor: string | null;
}

export interface MemberPageView {
  items: MemberProfileView[];
  nextCursor: string | null;
}

export interface MemberDetailView extends MemberProfileView {
  balance: CreditBalanceSnapshot;
}

/** A webhook endpoint as the console lists it. Core never returns its signing secret in a list. */
export interface WebhookEndpointView {
  id: string;
  url: string;
  description?: string | null;
  status?: string | null;
  eventTypes?: string[] | null;
  disabledReason?: string | null;
  failingSince?: string | null;
  createdAt?: string | null;
}

export interface WebhookDeliveryView {
  id: string;
  endpointId?: string | null;
  eventType?: string | null;
  status?: string | null;
  attemptCount?: number | null;
  nextAttemptAt?: string | null;
  lastResponseStatus?: number | null;
  lastError?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
}

/** A refund policy version (`VoucherRefundPolicyDto`). */
export interface RefundPolicyVersionView extends RefundPolicyView {
  version: number;
}

export interface StaffView {
  id: string;
  fullName?: string | null;
  email?: string | null;
  persona?: string | null;
  status?: string | null;
}

/** An invitation as the console lists it. The invitation token is only returned when it is created. */
export interface InvitationView {
  id: string;
  email?: string | null;
  persona?: string | null;
  status?: string | null;
  expiresAt?: string | null;
}

/** A campaign as the console lists it (`CampaignDto` in `@octap/contracts`, OCT-340). */
export interface CampaignView {
  id: string;
  name: string;
  description?: string | null;
  status: string;
  startsAt: string;
  endsAt: string;
  /** 20000 is 2x; null: it only groups vouchers. */
  multiplierBps: number | null;
  earnBoostLive: boolean;
  approvedAt?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
}

export interface CampaignDetailView extends CampaignView {
  vouchers: VoucherDto[];
}

/** `GET …/program` (`ProgramEvidence`): the loyalty program and the on-chain policy behind it. */
export interface ProgramView {
  programId: string;
  status: string;
  earnBps: number;
  expiryMs: number;
  provisionedAt: string;
  policyStatus: string;
  policy: { version: number; earnBps: number; expiryMs: number; publishedAt: string | null } | null;
}

export interface MemberSearch {
  q?: string;
  status?: 'ACTIVE' | 'BLOCKED';
  /** Only customers with this membership level. */
  levelId?: string;
  limit?: number;
  cursor?: string;
}

/** Reads only the console client offers (OCT-294). A tool whose read is missing is not offered. */
export interface ConsoleReads {
  getConnection(options?: RequestOptions): Promise<ConnectionInfo>;
  getRefundPolicy(options?: RequestOptions): Promise<RefundPolicyView>;
  listApiKeys(options?: RequestOptions): Promise<ApiKeyView[]>;
  getOrganization(options?: RequestOptions): Promise<OrganizationView>;
  getSignInOrigins(options?: RequestOptions): Promise<SignInOriginsView>;
  findMembers(search: MemberSearch, options?: RequestOptions): Promise<MemberPageView>;
  getMember(memberId: string, options?: RequestOptions): Promise<MemberDetailView>;
  consoleVouchers(options?: RequestOptions): Promise<VoucherDto[]>;
  consoleVoucher(voucherId: string, options?: RequestOptions): Promise<VoucherDto>;
  consoleVoucherBatches(includeArchived: boolean, options?: RequestOptions): Promise<VoucherBatchDto[]>;
  consoleVoucherBatch(batchId: string, options?: RequestOptions): Promise<VoucherBatchDetailDto>;
  getBudget(options?: RequestOptions): Promise<IssuanceBudgetDto>;
  consoleWebhookEndpoints(options?: RequestOptions): Promise<WebhookEndpointView[]>;
  consoleWebhookDeliveries(options?: RequestOptions): Promise<WebhookDeliveryView[]>;
  getRefundPolicyHistory(
    page: { limit: number; beforeVersion?: number },
    options?: RequestOptions,
  ): Promise<RefundPolicyVersionView[]>;
  listStaff(options?: RequestOptions): Promise<StaffView[]>;
  listInvitations(options?: RequestOptions): Promise<InvitationView[]>;
  consoleCampaigns(includeArchived: boolean, options?: RequestOptions): Promise<CampaignView[]>;
  consoleCampaign(campaignId: string, options?: RequestOptions): Promise<CampaignDetailView>;
  consoleProgram(options?: RequestOptions): Promise<ProgramView>;
  consoleMembership(options?: RequestOptions): Promise<MembershipView>;
  consoleMemberLevel(memberId: string, options?: RequestOptions): Promise<MemberLevelView>;
  consoleMemberLevelHistory(memberId: string, limit: number, options?: RequestOptions): Promise<LevelHistoryView>;
}

/** The member reads `get_member` uses besides `getMember`, which every Core client has. */
interface MemberActivityReads {
  listTransactions(
    memberId: string,
    options?: RequestOptions & { limit?: number; cursor?: string },
  ): Promise<LoyaltyTransactionPage>;
  listMemberVouchers(memberId: string, options?: RequestOptions): Promise<VoucherOwnershipDto[]>;
}

/** Tools that read the signed-in user's console routes; only the console client (`serve-http`) has them. */
export type ConsoleToolName =
  | 'get_connection'
  | 'get_refund_policy'
  | 'list_api_keys'
  | 'get_organization'
  | 'get_sign_in_origins'
  | 'find_member'
  | 'get_member'
  | 'get_members'
  | 'list_vouchers'
  | 'get_voucher'
  | 'list_voucher_batches'
  | 'get_voucher_batch'
  | 'get_budget'
  | 'list_webhook_endpoints'
  | 'list_webhook_deliveries'
  | 'get_refund_policy_history'
  | 'list_staff'
  | 'list_invitations'
  | 'list_campaigns'
  | 'get_campaign'
  | 'get_program'
  | 'get_membership'
  | 'get_member_level';

/** The read each console tool needs from the client. */
export const CONSOLE_READ: Record<ConsoleToolName, keyof ConsoleReads> = {
  get_connection: 'getConnection',
  get_refund_policy: 'getRefundPolicy',
  list_api_keys: 'listApiKeys',
  get_organization: 'getOrganization',
  get_sign_in_origins: 'getSignInOrigins',
  find_member: 'findMembers',
  get_member: 'getMember',
  get_members: 'getMember',
  list_vouchers: 'consoleVouchers',
  get_voucher: 'consoleVoucher',
  list_voucher_batches: 'consoleVoucherBatches',
  get_voucher_batch: 'consoleVoucherBatch',
  get_budget: 'getBudget',
  list_webhook_endpoints: 'consoleWebhookEndpoints',
  list_webhook_deliveries: 'consoleWebhookDeliveries',
  get_refund_policy_history: 'getRefundPolicyHistory',
  list_staff: 'listStaff',
  list_invitations: 'listInvitations',
  list_campaigns: 'consoleCampaigns',
  get_campaign: 'consoleCampaign',
  get_program: 'consoleProgram',
  get_membership: 'consoleMembership',
  get_member_level: 'consoleMemberLevel',
};

export const CONSOLE_TOOLS = Object.keys(CONSOLE_READ) as ConsoleToolName[];

// -------------------------------------------------------------------------------------------------
// Inputs and answers
// -------------------------------------------------------------------------------------------------

const EMPTY_INPUT = z.object({}).strict();
const VOUCHER_STATUSES = ['DRAFT', 'PENDING_APPROVAL', 'ACTIVE', 'PAUSED', 'EXPIRED', 'DEPLETED', 'ARCHIVED'] as const;

const MEMBER_PROFILE = z.object({
  memberId: z.string(),
  displayName: nullableString,
  email: nullableString,
  phoneNumber: nullableString,
  status: nullableString.describe('ACTIVE or BLOCKED'),
  joinedAt: nullableString,
  level: z
    .object({
      levelId: z.string(),
      name: z.string(),
      setBy: z
        .enum(['RULE', 'HAND', 'YOUR_SERVER'])
        .describe("RULE: OctaP moved them by the rule; HAND: the Owner set it; YOUR_SERVER: the merchant's server"),
      extraPoints: z.number().describe('Multiplier on every earn at this level: 1 is none, 1.5 gives 1.5x'),
    })
    .nullable()
    .describe("The member's membership level; null when they have none or the organization's levels are off"),
});

const SET_BY: Record<string, 'RULE' | 'HAND' | 'YOUR_SERVER'> = {
  AUTOMATIC: 'RULE',
  MANUAL: 'HAND',
  OWN_CODE: 'YOUR_SERVER',
};

function levelOf(level: CustomerLevelView | null | undefined): z.infer<typeof MEMBER_PROFILE>['level'] {
  if (!level) return null;
  return {
    levelId: level.id,
    name: level.name,
    setBy: SET_BY[level.source] ?? 'RULE',
    extraPoints: level.multiplierBps / 10_000,
  };
}

/** What a counting rule counts, for the model to read targets and progress in. */
function unitOf(rule: string | null): 'points' | 'money' | 'purchases' | null {
  return rule === 'POINTS_EARNED'
    ? 'points'
    : rule === 'MONEY_SPENT'
      ? 'money'
      : rule === 'PURCHASE_COUNT'
        ? 'purchases'
        : null;
}

function profileOf(member: MemberProfileView): z.infer<typeof MEMBER_PROFILE> {
  return {
    memberId: member.id,
    displayName: orNull(member.displayName),
    email: orNull(member.email),
    phoneNumber: orNull(member.phoneNumber),
    status: orNull(member.status),
    joinedAt: orNull(member.joinedAt),
    level: levelOf(member.level),
  };
}

const VOUCHER_SUMMARY = z.object({
  voucherId: z.string(),
  code: nullableString,
  title: nullableString,
  status: nullableString.describe(`One of ${VOUCHER_STATUSES.join(', ')}`),
  publishStatus: nullableString.describe('NOT_PUBLISHED, PUBLISHING, PUBLISHED or FAILED (on-chain terms)'),
  pointsCost: nullableNumber,
  discountType: nullableString,
  discountValue: nullableString,
  totalSupply: nullableNumber.describe('Null is unlimited'),
  claimedCount: nullableNumber,
  remainingSupply: nullableNumber.describe('Null is unlimited'),
  startsAt: nullableString,
  expiresAt: nullableString,
  batchId: nullableString,
  campaignId: nullableString.describe('The campaign it belongs to (get_campaign), null if none'),
  approvalStatus: nullableString.describe('The latest approval request: PENDING, APPROVED, REJECTED or WITHDRAWN'),
});

function voucherSummaryOf(voucher: VoucherDto): z.infer<typeof VOUCHER_SUMMARY> {
  const total = orNull(voucher.totalSupply);
  const claimed = orNull(voucher.claimedCount);
  return {
    voucherId: voucher.id,
    code: orNull(voucher.code),
    title: orNull(voucher.title),
    status: orNull(voucher.status),
    publishStatus: orNull(voucher.publishStatus),
    pointsCost: orNull(voucher.pointsCost),
    discountType: orNull(voucher.discountType),
    discountValue: orNull(voucher.discountValue),
    totalSupply: total,
    claimedCount: claimed,
    remainingSupply: total === null ? null : Math.max(0, total - (claimed ?? 0)),
    startsAt: orNull(voucher.startsAt),
    expiresAt: orNull(voucher.expiresAt),
    batchId: orNull(voucher.batchId),
    campaignId: orNull(voucher.campaignId),
    approvalStatus: orNull(voucher.approval?.status),
  };
}

export const VOUCHER_DETAIL = VOUCHER_SUMMARY.extend({
  description: nullableString,
  terms: z.record(z.string(), z.unknown()).nullable().describe('What the customer gets, as the merchant wrote it'),
  perMemberLimit: nullableNumber.describe('Null is no limit'),
  validForDays: nullableNumber.describe("Days a claimed voucher stays valid; null means until the voucher's expiry"),
  approval: z
    .object({
      status: nullableString,
      submittedAt: nullableString,
      reviewedAt: nullableString,
      reason: nullableString.describe('Why an Owner rejected it'),
    })
    .nullable(),
  createdAt: nullableString,
  updatedAt: nullableString,
});

export function voucherDetailOf(voucher: VoucherDto): z.infer<typeof VOUCHER_DETAIL> {
  const approval = voucher.approval;
  return {
    ...voucherSummaryOf(voucher),
    description: orNull(voucher.description),
    terms: orNull(voucher.terms),
    perMemberLimit: orNull(voucher.perMemberLimit),
    validForDays: orNull(voucher.validForDays),
    approval: approval
      ? {
          status: orNull(approval.status),
          submittedAt: orNull(approval.submittedAt),
          reviewedAt: orNull(approval.reviewedAt),
          reason: orNull(approval.reason),
        }
      : null,
    createdAt: orNull(voucher.createdAt),
    updatedAt: orNull(voucher.updatedAt),
  };
}

const BATCH = z.object({
  batchId: z.string(),
  name: nullableString,
  source: nullableString.describe('CONSOLE (CSV import) or API'),
  createdAt: nullableString,
  archivedAt: nullableString,
  statusCounts: z.record(z.string(), z.number()).describe('How many of its vouchers are in each status'),
});

function batchOf(batch: VoucherBatchDto): z.infer<typeof BATCH> {
  const counts: Record<string, number> = {};
  for (const [status, count] of Object.entries(batch.statusCounts ?? {})) {
    if (typeof count === 'number') counts[status] = count;
  }
  return {
    batchId: batch.id,
    name: orNull(batch.name),
    source: orNull(batch.source),
    createdAt: orNull(batch.createdAt),
    archivedAt: orNull(batch.archivedAt),
    statusCounts: counts,
  };
}

const CAMPAIGN_STATUSES = ['DRAFT', 'ACTIVE', 'PAUSED', 'ENDED', 'ARCHIVED'] as const;

export const CAMPAIGN = z.object({
  campaignId: z.string(),
  name: z.string(),
  description: nullableString,
  status: z.string().describe(`One of ${CAMPAIGN_STATUSES.join(', ')}`),
  startsAt: z.string(),
  endsAt: z.string().describe('Once this has passed, the campaign is over: it ends by itself'),
  multiplier: nullableNumber.describe('The earn boost, e.g. 2 for double points; null: it only groups vouchers'),
  earnBoostLive: z
    .boolean()
    .describe(
      'Whether an earn may name this campaign right now: ACTIVE, in its window, with a boost. When false, an earn ' +
        'that names it is refused (422), never earned at the base rate, so send that earn without campaignId',
    ),
  over: z.boolean().describe('Its window has passed, or it is ENDED or ARCHIVED: it takes no new vouchers'),
  approvedAt: nullableString.describe('When an Owner first activated it'),
});

export function campaignOf(campaign: CampaignView, now = Date.now()): z.infer<typeof CAMPAIGN> {
  return {
    campaignId: campaign.id,
    name: campaign.name,
    description: orNull(campaign.description),
    status: campaign.status,
    startsAt: campaign.startsAt,
    endsAt: campaign.endsAt,
    multiplier: campaign.multiplierBps === null ? null : campaign.multiplierBps / 10_000,
    earnBoostLive: campaign.earnBoostLive,
    over: campaignOver(campaign, now),
    approvedAt: orNull(campaign.approvedAt),
  };
}

/**
 * Over: ENDED or ARCHIVED, or past `endsAt` before Core's sweep has ended it (OCT-343). An earn at
 * exactly `endsAt` is still boosted, so only a later moment counts.
 */
export function campaignOver(campaign: Pick<CampaignView, 'status' | 'endsAt'>, now = Date.now()): boolean {
  return campaign.status === 'ENDED' || campaign.status === 'ARCHIVED' || Date.parse(campaign.endsAt) < now;
}

// -------------------------------------------------------------------------------------------------
// Registration
// -------------------------------------------------------------------------------------------------

/** The console reads (OCT-294). `allowed` already holds only the tools the client can serve. */
export function registerConsoleTools<Name extends string>(
  server: McpServer,
  core: Partial<ConsoleReads> & MemberActivityReads,
  allowed: ReadonlySet<string>,
  project?: Projection<Name>,
) {
  const projection = project as Projection<string> | undefined;
  const has = (tool: ConsoleToolName) => allowed.has(tool) && typeof core[CONSOLE_READ[tool]] === 'function';
  // Each method is bound once: `has` checked it exists.
  const call = <K extends keyof ConsoleReads>(key: K): ConsoleReads[K] =>
    (core[key] as unknown as (...args: unknown[]) => unknown).bind(core) as ConsoleReads[K];

  if (has('get_connection')) {
    const getConnection = call('getConnection');
    registerRead(
      server,
      'get_connection',
      {
        description:
          'Show which OctaP organization this session is connected to, the persona (Business Owner or ' +
          "Business Developer), the signed-in user, when the sign-in expires, and the organization's time zone " +
          'and currency. Every other tool reads this organization only. Read dates ("this month", "yesterday") ' +
          'in this time zone, and amounts in this currency. `now` is the time of this call, for "in 2 hours" or "today".',
        input: EMPTY_INPUT,
        output: z.object({
          organization: z.object({ id: z.string(), name: z.string(), slug: z.string() }),
          timeZone: nullableString.describe('IANA, e.g. Asia/Ho_Chi_Minh'),
          now: z.string().describe("The time now, in the organization's time zone (UTC without one)"),
          currency: nullableString.describe('ISO 4217, e.g. VND'),
          persona: z.string(),
          signedInAs: z.string(),
          expiresAt: z.string(),
        }),
        run: async (_args, signal) => {
          const connection = await getConnection({ signal });
          return {
            organization: {
              id: connection.organization.id,
              name: connection.organization.name,
              slug: connection.organization.slug,
            },
            timeZone: orNull(connection.timeZone),
            now: isoInZone(Date.now(), connection.timeZone ?? null),
            currency: orNull(connection.currency),
            persona: connection.persona,
            signedInAs: connection.signedInAs,
            expiresAt: connection.expiresAt,
          };
        },
      },
      projection,
    );
  }

  if (has('get_organization')) {
    const getOrganization = call('getOrganization');
    registerRead(
      server,
      'get_organization',
      {
        description:
          "Read the connected organization's profile: display and legal name, type, status, and whether new " +
          "vouchers need an Owner's approval before they go live. Tax and identity numbers are never returned.",
        input: EMPTY_INPUT,
        output: z.object({
          organizationId: z.string(),
          name: z.string(),
          slug: z.string(),
          legalName: nullableString,
          organizationType: nullableString,
          status: nullableString,
          voucherApprovalRequired: z.boolean().nullable(),
          logoUrl: nullableString,
        }),
        run: async (_args, signal) => {
          const org = await getOrganization({ signal });
          return {
            organizationId: org.id,
            name: org.name,
            slug: org.slug,
            legalName: orNull(org.legalName),
            organizationType: orNull(org.organizationType),
            status: orNull(org.status),
            voucherApprovalRequired: orNull(org.voucherApprovalRequired),
            logoUrl: orNull(org.logoUrl),
          };
        },
      },
      projection,
    );
  }

  if (has('get_sign_in_origins')) {
    const getSignInOrigins = call('getSignInOrigins');
    registerRead(
      server,
      'get_sign_in_origins',
      {
        description:
          'List the web origins (scheme, host and port, e.g. https://shop.example or http://localhost:3000) whose ' +
          "pages may receive a customer's sign-in for this organization. A store page whose origin is not on the " +
          'list is refused (403) when the customer signs in, and an empty list refuses every page. Compare the ' +
          "store page's exact origin: http and https, www, and the port all count. Read-only: only a user in the " +
          'OctaP console (Settings, Sign-in origins) changes the list; no tool does.',
        input: EMPTY_INPUT,
        output: z.object({ origins: z.array(z.string()) }),
        run: async (_args, signal) => {
          const view = await getSignInOrigins({ signal });
          return { origins: view.origins ?? [] };
        },
      },
      projection,
    );
  }

  if (has('find_member')) {
    const findMembers = call('findMembers');
    registerRead(
      server,
      'find_member',
      {
        description:
          'Find members of the organization by name, email or phone number (query), by status, or by ' +
          'membership level (levelId, from get_membership). Each member ' +
          'comes with their level. Returns their member ids for the other member tools, a page at ' +
          'a time: pass nextCursor back as cursor for the next page. When several members match, show the user ' +
          'their names and masked contact details and ask which one: never read every match.',
        input: z
          .object({
            query: z.string().trim().min(1).max(100).optional().describe('Part of a name, email or phone number'),
            status: z.enum(['ACTIVE', 'BLOCKED']).optional(),
            levelId: z
              .uuid()
              .optional()
              .describe('Only members at this membership level (a levelId from get_membership)'),
            limit: z.number().int().min(1).max(50).default(20).describe('Members per page (1-50, default 20)'),
            cursor: z.string().min(1).max(500).optional().describe('nextCursor of the previous page'),
          })
          .strict(),
        output: z.object({
          members: z.array(MEMBER_PROFILE),
          nextCursor: nullableString,
          note: nullableString.describe('Set when the answer needs the user, e.g. several members match'),
        }),
        run: async (args, signal) => {
          const page = await findMembers(
            {
              ...(args.query ? { q: args.query } : {}),
              ...(args.status ? { status: args.status } : {}),
              ...(args.levelId ? { levelId: args.levelId } : {}),
              limit: args.limit ?? 20,
              ...(args.cursor ? { cursor: args.cursor } : {}),
            },
            { signal },
          );
          const several = page.items.length > 1 || page.nextCursor;
          return {
            members: page.items.map(profileOf),
            nextCursor: orNull(page.nextCursor),
            note:
              several && args.query
                ? "Several members match. Ask the user which one before reading anyone's data."
                : null,
          };
        },
      },
      projection,
    );
  }

  if (has('get_member')) {
    const getMember = call('getMember');
    const listTransactions = core.listTransactions.bind(core);
    const listMemberVouchers = core.listMemberVouchers.bind(core);
    registerRead(
      server,
      'get_member',
      {
        description:
          'Read one member: profile, status and points balance, and optionally their most recent transactions ' +
          'and the vouchers they hold, in one call. Use find_member first when you only have a name, email ' +
          'or phone. Voucher serial codes are never returned.',
        input: z
          .object({
            memberId: z.string().uuid().describe('From find_member'),
            include: z
              .array(z.enum(['transactions', 'vouchers']))
              .max(2)
              .default([])
              .describe('Also read recent transactions and/or vouchers held'),
            limit: z
              .number()
              .int()
              .min(1)
              .max(20)
              .default(5)
              .describe('How many transactions and vouchers to include (1-20, default 5)'),
          })
          .strict(),
        output: z.object({
          member: MEMBER_PROFILE,
          balance: BALANCE,
          recentTransactions: z.array(TRANSACTION).nullable().describe('Null unless asked for'),
          vouchers: z.array(OWNERSHIP).nullable().describe('Null unless asked for; newest first'),
        }),
        notFound: 'No member with this id in the connected organization. Use find_member to look them up.',
        run: async (args, signal) => {
          const include = new Set(args.include ?? []);
          const limit = args.limit ?? 5;
          const [detail, transactions, vouchers] = await Promise.all([
            getMember(args.memberId, { signal }),
            include.has('transactions') ? listTransactions(args.memberId, { limit, signal }) : null,
            include.has('vouchers') ? listMemberVouchers(args.memberId, { signal }) : null,
          ]);
          return {
            member: profileOf(detail),
            balance: balanceOf(detail.balance ?? {}, detail.id),
            recentTransactions: transactions ? transactions.items.map(transactionOf) : null,
            // Core's route has no limit yet, so the newest are kept here.
            vouchers: vouchers ? vouchers.slice(0, limit).map(ownershipOf) : null,
          };
        },
      },
      projection,
    );
  }

  if (has('get_members')) {
    const getMember = call('getMember');
    registerRead(
      server,
      'get_members',
      {
        description:
          'Read several members at once (up to 20 ids from find_member or a list): profile, status and points ' +
          'balance each. Use it instead of calling get_member once per member. Ids not in the organization are ' +
          'listed under notFound.',
        input: z.object({ memberIds: z.array(z.string().uuid()).min(1).max(20).describe('From find_member') }).strict(),
        output: z.object({
          members: z.array(z.object({ member: MEMBER_PROFILE, balance: BALANCE })),
          notFound: z.array(z.string()),
        }),
        run: async (args, signal) => {
          const ids = [...new Set(args.memberIds)];
          const found: Array<{ member: z.infer<typeof MEMBER_PROFILE>; balance: z.infer<typeof BALANCE> }> = [];
          const notFound: string[] = [];
          // Five at a time: one tool call, one trail row, without a burst at Core.
          for (let i = 0; i < ids.length; i += 5) {
            const batch = ids.slice(i, i + 5);
            const results = await Promise.allSettled(batch.map((id) => getMember(id, { signal })));
            results.forEach((outcome, index) => {
              if (outcome.status === 'fulfilled')
                found.push({
                  member: profileOf(outcome.value),
                  balance: balanceOf(outcome.value.balance ?? {}, outcome.value.id),
                });
              else if (isOctaApiError(outcome.reason) && outcome.reason.statusCode === 404) notFound.push(batch[index]);
              else throw outcome.reason;
            });
          }
          return { members: found, notFound };
        },
      },
      projection,
    );
  }

  if (has('list_vouchers')) {
    const consoleVouchers = call('consoleVouchers');
    registerRead(
      server,
      'list_vouchers',
      {
        description:
          "List the organization's reward catalog: each voucher's status, points cost, discount, supply left " +
          'and dates. Filter by status (e.g. PENDING_APPROVAL for vouchers waiting for an Owner, DRAFT for ' +
          'ones not live yet) or by words in the title or code.',
        input: z
          .object({
            status: z.enum(VOUCHER_STATUSES).optional(),
            query: z.string().trim().min(1).max(100).optional().describe('Words in the title or code'),
            limit: z.number().int().min(1).max(50).default(20).describe('Vouchers to return (1-50, default 20)'),
          })
          .strict(),
        output: z.object({
          vouchers: z.array(VOUCHER_SUMMARY),
          matching: z.number().describe('How many vouchers match, before the limit'),
        }),
        run: async (args, signal) => {
          const needle = args.query?.toLowerCase();
          const matching = (await consoleVouchers({ signal })).filter(
            (voucher) =>
              (!args.status || voucher.status === args.status) &&
              (!needle ||
                voucher.title?.toLowerCase().includes(needle) ||
                voucher.code?.toLowerCase().includes(needle)),
          );
          return { vouchers: matching.slice(0, args.limit ?? 20).map(voucherSummaryOf), matching: matching.length };
        },
      },
      projection,
    );
  }

  if (has('get_voucher')) {
    const consoleVoucher = call('consoleVoucher');
    registerRead(
      server,
      'get_voucher',
      {
        description:
          'Read one voucher in full: what the customer gets (terms), limits, dates, supply left, and its ' +
          'latest approval request (status, and the reason if an Owner rejected it).',
        input: z.object({ voucherId: z.string().uuid().describe('From list_vouchers') }).strict(),
        output: VOUCHER_DETAIL,
        notFound: 'No voucher with this id in the connected organization. Use list_vouchers to look it up.',
        run: async (args, signal) => voucherDetailOf(await consoleVoucher(args.voucherId, { signal })),
      },
      projection,
    );
  }

  if (has('list_voucher_batches')) {
    const consoleVoucherBatches = call('consoleVoucherBatches');
    registerRead(
      server,
      'list_voucher_batches',
      {
        description:
          'List the voucher batches (vouchers imported together from a CSV or created together through the ' +
          'API), newest first, with how many of their vouchers are in each status.',
        input: z
          .object({
            includeArchived: z.boolean().default(false).describe('Also list archived batches'),
          })
          .strict(),
        output: z.object({ batches: z.array(BATCH) }),
        run: async (args, signal) => ({
          batches: (await consoleVoucherBatches(args.includeArchived ?? false, { signal })).map(batchOf),
        }),
      },
      projection,
    );
  }

  if (has('get_voucher_batch')) {
    const consoleVoucherBatch = call('consoleVoucherBatch');
    registerRead(
      server,
      'get_voucher_batch',
      {
        description: "Read one voucher batch and every voucher in it, with each voucher's status and supply.",
        input: z.object({ batchId: z.string().uuid().describe('From list_voucher_batches') }).strict(),
        output: BATCH.extend({ vouchers: z.array(VOUCHER_SUMMARY) }),
        notFound: 'No voucher batch with this id in the connected organization. Use list_voucher_batches.',
        run: async (args, signal) => {
          const batch = await consoleVoucherBatch(args.batchId, { signal });
          return { ...batchOf(batch), vouchers: (batch.vouchers ?? []).map(voucherSummaryOf) };
        },
      },
      projection,
    );
  }

  if (has('list_campaigns')) {
    const consoleCampaigns = call('consoleCampaigns');
    registerRead(
      server,
      'list_campaigns',
      {
        description:
          "List the organization's campaigns (time-boxed promotions, OCT-340): status, window, earn boost and " +
          'whether the boost is live now. A campaign boosts the earns that name it, groups vouchers, or both. ' +
          'Use live: true for only the campaigns boosting earns right now.',
        input: z
          .object({
            status: z.enum(CAMPAIGN_STATUSES).optional(),
            live: z.boolean().optional().describe('Only campaigns whose earn boost is live now'),
            includeArchived: z.boolean().default(false).describe('Also list archived campaigns'),
          })
          .strict(),
        output: z.object({ campaigns: z.array(CAMPAIGN) }),
        run: async (args, signal) => {
          const campaigns = await consoleCampaigns(args.includeArchived ?? false, { signal });
          return {
            campaigns: campaigns
              .filter(
                (campaign) =>
                  (!args.status || campaign.status === args.status) &&
                  (args.live === undefined || campaign.earnBoostLive === args.live),
              )
              .map((campaign) => campaignOf(campaign)),
          };
        },
      },
      projection,
    );
  }

  if (has('get_campaign')) {
    const consoleCampaign = call('consoleCampaign');
    registerRead(
      server,
      'get_campaign',
      {
        description: "Read one campaign and every voucher that belongs to it, with each voucher's status and supply.",
        input: z.object({ campaignId: z.string().uuid().describe('From list_campaigns') }).strict(),
        output: CAMPAIGN.extend({ vouchers: z.array(VOUCHER_SUMMARY) }),
        notFound: 'No campaign with this id in the connected organization. Use list_campaigns to look it up.',
        run: async (args, signal) => {
          const campaign = await consoleCampaign(args.campaignId, { signal });
          return { ...campaignOf(campaign), vouchers: (campaign.vouchers ?? []).map(voucherSummaryOf) };
        },
      },
      projection,
    );
  }

  if (has('get_program')) {
    const consoleProgram = call('consoleProgram');
    registerRead(
      server,
      'get_program',
      {
        description:
          "Read the organization's loyalty program: its status, the earn rate (points per 1 of purchase), how " +
          'long points last, and whether the rules published on-chain match the ones OctaP applies.',
        input: EMPTY_INPUT,
        notFound:
          'This organization has no loyalty program yet. A platform admin provisions it after the organization ' +
          'is approved.',
        output: z.object({
          status: z.string(),
          earnRate: z.number().describe('Points per 1 (VND) of purchase, e.g. 0.01 is 1 point per 100 VND'),
          earnBps: z.number().describe('The same rate in basis points: 100 is 1%'),
          pointsExpireAfterDays: z.number().describe('How many days points stay valid after they are earned'),
          provisionedAt: z.string(),
          onChainPolicy: z
            .string()
            .describe('MATCH: the chain holds the same rules; MISMATCH: it differs; UNAVAILABLE: not read'),
          policyVersion: nullableNumber,
          policyPublishedAt: nullableString,
        }),
        run: async (_args, signal) => {
          const program = await consoleProgram({ signal });
          return {
            status: program.status,
            earnRate: program.earnBps / 10_000,
            earnBps: program.earnBps,
            pointsExpireAfterDays: Math.round((program.expiryMs / 86_400_000) * 10) / 10,
            provisionedAt: program.provisionedAt,
            onChainPolicy: program.policyStatus,
            policyVersion: orNull(program.policy?.version),
            policyPublishedAt: orNull(program.policy?.publishedAt),
          };
        },
      },
      projection,
    );
  }
  if (has('get_membership')) {
    const consoleMembership = call('consoleMembership');
    const getOrganization = typeof core.getOrganization === 'function' ? call('getOrganization') : null;
    registerRead(
      server,
      'get_membership',
      {
        description:
          "Read the organization's membership levels (such as Silver, Gold, Platinum): who runs them, the rule " +
          'customers move up by and its unit, how they move down, and each level with its target, extra points ' +
          'and how many customers hold it now. Use it for any question about levels; then find_member with a ' +
          "levelId lists a level's members and get_member_level says how far they are from the next one.",
        input: EMPTY_INPUT,
        output: z.object({
          mode: z
            .enum(['OFF', 'OCTAP', 'OWN_CODE'])
            .describe(
              "OFF: no levels; OCTAP: OctaP moves customers by the rule; OWN_CODE: the merchant's server sets them",
            ),
          rule: nullableString.describe(
            'POINTS_EARNED, MONEY_SPENT, PURCHASE_COUNT or MANUAL (by hand); null until picked',
          ),
          unit: nullableString.describe(
            'What targets and progress count: points, money (in currency, see below) or purchases; null by hand',
          ),
          currency: nullableString.describe(
            "For a money rule, the organization's currency (ISO 4217): targets and progress are in its smallest " +
              'unit, e.g. VND in đồng or USD in cents (50000 is 500 USD); null for other rules',
          ),
          moveDown: z
            .string()
            .describe('NEVER, or YEARLY: every 12 months a customer who earned less moves down one level'),
          levels: z
            .array(
              z.object({
                levelId: z.string(),
                name: z.string(),
                target: nullableNumber.describe('What a customer must reach, in unit; null by hand'),
                extraPoints: z
                  .number()
                  .describe('Multiplier on every earn: 1 is none; added to a campaign boost, at most 10x'),
                customers: z.number().describe('Customers who hold it now'),
              }),
            )
            .describe('Lowest first'),
          note: nullableString,
        }),
        run: async (_args, signal) => {
          const membership = await consoleMembership({ signal });
          // Money is counted in the organization's own currency, which an Owner may set to any ISO 4217 code.
          const currency =
            membership.rule === 'MONEY_SPENT' && getOrganization
              ? orNull((await getOrganization({ signal })).currency)
              : null;
          return {
            mode: membership.mode as 'OFF' | 'OCTAP' | 'OWN_CODE',
            rule: orNull(membership.rule),
            unit: unitOf(membership.rule),
            currency,
            moveDown: membership.downgrade,
            levels: membership.levels.map((level) => ({
              levelId: level.id,
              name: level.name,
              target: orNull(level.target),
              extraPoints: level.multiplierBps / 10_000,
              customers: level.customers,
            })),
            note:
              membership.mode === 'OFF'
                ? 'Levels are off: customers have no level now. The levels are kept for when they are turned on.'
                : membership.mode === 'OWN_CODE'
                  ? "The merchant's server sets each level: OctaP has no rule or progress for them."
                  : null,
          };
        },
      },
      projection,
    );
  }

  if (has('get_member_level')) {
    const consoleMemberLevel = call('consoleMemberLevel');
    const getHistory = typeof core.consoleMemberLevelHistory === 'function' ? call('consoleMemberLevelHistory') : null;
    const ACTOR: Record<string, string> = { USER: 'a person', CREDENTIAL: 'an API key', SYSTEM: 'OctaP' };
    registerRead(
      server,
      'get_member_level',
      {
        description:
          "Read up to 20 members' membership level and how far each is from the next level (for example, who " +
          'is closest to Platinum), closest to their next level first, and for a single member their level ' +
          'history if asked. Member ids come from ' +
          'find_member; get_membership gives the levels and their targets.',
        input: z
          .object({
            memberIds: z.array(z.uuid()).min(1).max(20).describe('1 to 20 member ids from find_member'),
            includeHistory: z
              .boolean()
              .default(false)
              .describe('With one member id: also their latest level changes (from, to, why, who, when)'),
          })
          .strict(),
        output: z.object({
          members: z.array(
            z.object({
              memberId: z.string(),
              level: MEMBER_PROFILE.shape.level,
              progress: z
                .object({
                  rule: z.string(),
                  unit: nullableString.describe(
                    "points, money (the organization's currency from get_membership, smallest unit) or purchases",
                  ),
                  counted: z.number().describe('What counts so far, in unit'),
                  countedSince: nullableString.describe('Only activity from this moment counts; null for all of it'),
                  nextLevel: z
                    .object({ name: z.string(), target: z.number(), remaining: z.number(), extraPoints: z.number() })
                    .nullable()
                    .describe('The next level up and how much is still needed; null at the highest level'),
                  mayMoveDownAt: nullableString,
                })
                .nullable()
                .describe('null unless OctaP runs the levels by a rule that counts something'),
              history: z
                .array(
                  z.object({
                    from: nullableString,
                    to: nullableString,
                    cause: z.string(),
                    by: z.string(),
                    reason: nullableString,
                    counted: nullableNumber,
                    at: z.string(),
                  }),
                )
                .nullable(),
              error: nullableString.describe('Set when this member could not be read, e.g. not found'),
            }),
          ),
        }),
        run: async (args, signal) => {
          const withHistory = args.includeHistory === true && args.memberIds.length === 1 && getHistory !== null;
          const members = await Promise.all(
            args.memberIds.map(async (memberId) => {
              try {
                const [read, history] = await Promise.all([
                  consoleMemberLevel(memberId, { signal }),
                  withHistory ? getHistory!(memberId, 10, { signal }) : Promise.resolve(null),
                ]);
                const progress = read.progress;
                return {
                  memberId,
                  level: levelOf(read.level),
                  progress: progress
                    ? {
                        rule: progress.rule,
                        unit: unitOf(progress.rule),
                        counted: progress.total,
                        countedSince: orNull(progress.countedSince),
                        nextLevel: progress.next
                          ? {
                              name: progress.next.name,
                              target: progress.next.target,
                              remaining: progress.next.remaining,
                              extraPoints: progress.next.multiplierBps / 10_000,
                            }
                          : null,
                        mayMoveDownAt: orNull(progress.nextDownCheckAt),
                      }
                    : null,
                  history: history
                    ? history.items.map((change) => ({
                        from: change.from?.name ?? null,
                        to: change.to?.name ?? null,
                        cause: change.cause,
                        by: ACTOR[change.actorType] ?? change.actorType,
                        reason: orNull(change.reason),
                        counted: change.rule ? change.rule.total : null,
                        at: change.createdAt,
                      }))
                    : null,
                  error: null,
                };
              } catch (error) {
                // One member that can't be read doesn't hide the others.
                if (!isOctaApiError(error) || error.statusCode !== 404) throw error;
                return {
                  memberId,
                  level: null,
                  progress: null,
                  history: null,
                  error: 'Not found in this organization',
                };
              }
            }),
          );
          // Closest to their next level first, so "who is closest" is the top of the list rather than a sort the
          // model does itself; members with no next level (or not found) keep their order at the end.
          const remaining = (member: (typeof members)[number]) => member.progress?.nextLevel?.remaining ?? Infinity;
          const sorted = members
            .map((member, index) => ({ member, index }))
            .sort((a, b) => remaining(a.member) - remaining(b.member) || a.index - b.index)
            .map(({ member }) => member);
          return { members: sorted };
        },
      },
      projection,
    );
  }

  if (has('get_budget')) {
    const getBudget = call('getBudget');
    registerRead(
      server,
      'get_budget',
      {
        description:
          'Read how many more points the organization can issue: remaining, capacity, the share used, a ' +
          "low-budget warning (the highest of the Owner's alert percentages reached), earns waiting for a " +
          'top-up and the top-up they need, and recent top-ups. Points, not money.',
        input: EMPTY_INPUT,
        notFound:
          'This organization has no active loyalty program yet, so it has no points budget. A platform admin ' +
          'provisions the program.',
        output: z.object({
          remaining: nullableNumber,
          capacity: nullableNumber.describe('The initial budget plus every top-up'),
          initialBudget: nullableNumber,
          usedPercent: nullableNumber,
          warningThreshold: nullableNumber.describe(
            "The highest of the Owner's alert percentages (80 and 95 by default) a shard has used, otherwise null",
          ),
          awaitingEarns: nullableNumber.describe('Earns waiting for a top-up; they fail after 72 hours without one'),
          awaitingPoints: nullableNumber,
          topUpNeeded: nullableNumber.describe('The smallest top-up that sends every waiting earn'),
          capRaiseNeeded: nullableNumber.describe('How far the budget cap must rise first for that top-up to fit'),
          lowestShardRemaining: nullableNumber.describe(
            'Earns can fail when one shard runs out, even while the total is above zero',
          ),
          recentTopUps: z.array(
            z.object({ amount: nullableNumber, status: nullableString, createdAt: nullableString }),
          ),
          observedAt: nullableString,
        }),
        run: async (_args, signal) => {
          const budget = await getBudget({ signal });
          const capacity = orNull(budget.capacity);
          const remaining = orNull(budget.remaining);
          const shards = budget.shards ?? [];
          return {
            remaining,
            capacity,
            initialBudget: orNull(budget.initialBudget),
            usedPercent:
              capacity && remaining !== null ? Math.round(((capacity - remaining) / capacity) * 1000) / 10 : null,
            warningThreshold: orNull(budget.warningThreshold),
            awaitingEarns: orNull(budget.awaiting?.earns),
            awaitingPoints: orNull(budget.awaiting?.points),
            topUpNeeded: orNull(budget.awaiting?.topUpNeeded),
            capRaiseNeeded: orNull(budget.awaiting?.capRaiseNeeded),
            lowestShardRemaining: shards.length ? Math.min(...shards.map((shard) => shard.remaining)) : null,
            recentTopUps: (budget.recentTopUps ?? []).map((topUp) => ({
              amount: orNull(topUp.amount),
              status: orNull(topUp.status),
              createdAt: orNull(topUp.createdAt),
            })),
            observedAt: orNull(budget.observedAt),
          };
        },
      },
      projection,
    );
  }

  if (has('get_refund_policy')) {
    const getRefundPolicy = call('getRefundPolicy');
    registerRead(
      server,
      'get_refund_policy',
      {
        description:
          "Read the organization's current voucher refund policy: which vouchers can be refunded (unused, " +
          'expired, redeemed), whether a refunded unused voucher goes back to stock, and the refund window in days.',
        input: EMPTY_INPUT,
        output: z.object({
          version: nullableNumber,
          allowUnused: z.boolean().nullable(),
          allowExpired: z.boolean().nullable(),
          allowRedeemed: z.boolean().nullable(),
          restockUnused: z.boolean().nullable(),
          refundWindowDays: nullableNumber,
          reason: nullableString,
          publishedAt: nullableString,
        }),
        run: async (_args, signal) => {
          const policy = await getRefundPolicy({ signal });
          return {
            version: orNull(policy.version),
            allowUnused: orNull(policy.allowUnused),
            allowExpired: orNull(policy.allowExpired),
            allowRedeemed: orNull(policy.allowRedeemed),
            restockUnused: orNull(policy.restockUnused),
            refundWindowDays: orNull(policy.refundWindowDays),
            reason: orNull(policy.reason),
            publishedAt: orNull(policy.createdAt),
          };
        },
      },
      projection,
    );
  }

  if (has('list_api_keys')) {
    const listApiKeys = call('listApiKeys');
    registerRead(
      server,
      'list_api_keys',
      {
        description:
          "List the organization's API keys: name, key prefix, scopes (read, or read and write), status, " +
          'environment (LIVE, or SANDBOX for test keys), when each was created and last used. The keys themselves ' +
          'are never returned.',
        input: EMPTY_INPUT,
        output: z.object({
          keys: z.array(
            z.object({
              name: nullableString,
              keyPrefix: nullableString,
              scopes: z.array(z.string()),
              status: nullableString,
              environment: nullableString.describe('LIVE, or SANDBOX: a test key that never moves real points'),
              createdAt: nullableString,
              lastUsedAt: nullableString,
            }),
          ),
        }),
        // Whitelist the fields, so nothing Core adds later passes through unreviewed.
        run: async (_args, signal) => ({
          keys: (await listApiKeys({ signal })).map((key) => ({
            name: orNull(key.name),
            keyPrefix: orNull(key.keyPrefix),
            scopes: key.scopes ?? [],
            status: orNull(key.status),
            environment: orNull(key.environment),
            createdAt: orNull(key.createdAt),
            lastUsedAt: orNull(key.lastUsedAt),
          })),
        }),
      },
      projection,
    );
  }

  if (has('list_webhook_endpoints')) {
    const consoleWebhookEndpoints = call('consoleWebhookEndpoints');
    registerRead(
      server,
      'list_webhook_endpoints',
      {
        description:
          "List the organization's webhook endpoints: where events are sent and whether each is enabled. " +
          'Signing secrets are never returned, and query strings are hidden from the URLs.',
        input: EMPTY_INPUT,
        output: z.object({
          endpoints: z.array(
            z.object({
              endpointId: z.string(),
              url: z.string().describe('Without its query string, which may carry a token'),
              description: nullableString,
              status: nullableString.describe('ACTIVE or DISABLED'),
              eventTypes: z.array(z.string()).nullable().describe('The event types it receives; null for every type'),
              disabledReason: nullableString.describe(
                'FAILING when OctaP turned it off because its deliveries kept failing',
              ),
              failingSince: nullableString.describe(
                'Since when its deliveries have been failing; null while they succeed',
              ),
              createdAt: nullableString,
            }),
          ),
        }),
        run: async (_args, signal) => ({
          endpoints: (await consoleWebhookEndpoints({ signal })).map((endpoint) => ({
            endpointId: endpoint.id,
            url: withoutQuery(endpoint.url),
            description: orNull(endpoint.description),
            status: orNull(endpoint.status),
            eventTypes: endpoint.eventTypes ?? null,
            disabledReason: orNull(endpoint.disabledReason),
            failingSince: orNull(endpoint.failingSince),
            createdAt: orNull(endpoint.createdAt),
          })),
        }),
      },
      projection,
    );
  }

  if (has('list_webhook_deliveries')) {
    const consoleWebhookDeliveries = call('consoleWebhookDeliveries');
    registerRead(
      server,
      'list_webhook_deliveries',
      {
        description:
          'List recent webhook deliveries, newest first: the event, its status (PENDING while retrying, DELIVERED, ' +
          'or DEAD_LETTER once retries ran out), attempts, the last HTTP status and error, and the next retry. Use it to answer ' +
          '"why did my webhook fail?".',
        input: z
          .object({
            status: z.enum(['PENDING', 'DELIVERED', 'DEAD_LETTER']).optional(),
            endpointId: z.string().uuid().optional().describe('From list_webhook_endpoints'),
            limit: z.number().int().min(1).max(50).default(20).describe('Deliveries to return (1-50, default 20)'),
          })
          .strict(),
        output: z.object({
          deliveries: z.array(
            z.object({
              deliveryId: z.string(),
              endpointId: nullableString,
              eventType: nullableString,
              status: nullableString,
              attemptCount: nullableNumber,
              lastResponseStatus: nullableNumber,
              lastError: nullableString,
              nextAttemptAt: nullableString,
              createdAt: nullableString,
            }),
          ),
          matching: z.number().describe('How many deliveries match, before the limit'),
        }),
        run: async (args, signal) => {
          const matching = (await consoleWebhookDeliveries({ signal })).filter(
            (delivery) =>
              (!args.status || delivery.status === args.status) &&
              (!args.endpointId || delivery.endpointId === args.endpointId),
          );
          return {
            deliveries: matching.slice(0, args.limit ?? 20).map((delivery) => ({
              deliveryId: delivery.id,
              endpointId: orNull(delivery.endpointId),
              eventType: orNull(delivery.eventType),
              status: orNull(delivery.status),
              attemptCount: orNull(delivery.attemptCount),
              lastResponseStatus: orNull(delivery.lastResponseStatus),
              // Bounded: it is the receiver's error text, not ours.
              lastError: delivery.lastError ? delivery.lastError.slice(0, 300) : null,
              nextAttemptAt: orNull(delivery.nextAttemptAt),
              createdAt: orNull(delivery.createdAt),
            })),
            matching: matching.length,
          };
        },
      },
      projection,
    );
  }

  if (has('get_refund_policy_history')) {
    const getRefundPolicyHistory = call('getRefundPolicyHistory');
    registerRead(
      server,
      'get_refund_policy_history',
      {
        description:
          'List earlier versions of the voucher refund policy, newest first, with the reason given for each ' +
          'change. Pass nextBeforeVersion back as beforeVersion for older versions.',
        input: z
          .object({
            limit: z.number().int().min(1).max(50).default(10).describe('Versions to return (1-50, default 10)'),
            beforeVersion: z.number().int().min(1).optional(),
          })
          .strict(),
        output: z.object({
          versions: z.array(
            z.object({
              version: z.number(),
              allowUnused: z.boolean().nullable(),
              allowExpired: z.boolean().nullable(),
              allowRedeemed: z.boolean().nullable(),
              restockUnused: z.boolean().nullable(),
              refundWindowDays: nullableNumber,
              reason: nullableString,
              publishedAt: nullableString,
            }),
          ),
          nextBeforeVersion: nullableNumber,
        }),
        run: async (args, signal) => {
          const limit = args.limit ?? 10;
          const rows = await getRefundPolicyHistory(
            { limit, ...(args.beforeVersion ? { beforeVersion: args.beforeVersion } : {}) },
            { signal },
          );
          return {
            versions: rows.map((policy) => ({
              version: policy.version,
              allowUnused: orNull(policy.allowUnused),
              allowExpired: orNull(policy.allowExpired),
              allowRedeemed: orNull(policy.allowRedeemed),
              restockUnused: orNull(policy.restockUnused),
              refundWindowDays: orNull(policy.refundWindowDays),
              reason: orNull(policy.reason),
              publishedAt: orNull(policy.createdAt),
            })),
            nextBeforeVersion: rows.length === limit ? rows[rows.length - 1].version : null,
          };
        },
      },
      projection,
    );
  }

  if (has('list_staff')) {
    const listStaff = call('listStaff');
    registerRead(
      server,
      'list_staff',
      {
        description:
          'List who can sign in to the console for this organization: name, email, role (Owner or Business ' +
          'Developer) and status (active or suspended).',
        input: EMPTY_INPUT,
        output: z.object({
          staff: z.array(
            z.object({
              userId: z.string(),
              fullName: nullableString,
              email: nullableString,
              persona: nullableString,
              status: nullableString,
            }),
          ),
        }),
        run: async (_args, signal) => ({
          staff: (await listStaff({ signal })).map((person) => ({
            userId: person.id,
            fullName: orNull(person.fullName),
            email: orNull(person.email),
            persona: orNull(person.persona),
            status: orNull(person.status),
          })),
        }),
      },
      projection,
    );
  }

  if (has('list_invitations')) {
    const listInvitations = call('listInvitations');
    registerRead(
      server,
      'list_invitations',
      {
        description:
          'List invitations to join the console: email, role, status (pending, accepted, revoked or expired) ' +
          'and expiry. Invitation links are never returned.',
        input: EMPTY_INPUT,
        output: z.object({
          invitations: z.array(
            z.object({
              invitationId: z.string(),
              email: nullableString,
              persona: nullableString,
              status: nullableString,
              expiresAt: nullableString,
            }),
          ),
        }),
        run: async (_args, signal) => ({
          invitations: (await listInvitations({ signal })).map((invitation) => ({
            invitationId: invitation.id,
            email: orNull(invitation.email),
            persona: orNull(invitation.persona),
            status: orNull(invitation.status),
            expiresAt: orNull(invitation.expiresAt),
          })),
        }),
      },
      projection,
    );
  }
}

/** A URL without its query string or fragment, which may carry a token; the input unchanged if unparsable. */
function withoutQuery(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return url.split(/[?#]/)[0];
  }
}
