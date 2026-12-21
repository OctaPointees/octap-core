import { McpServer, type ServerContext } from '@modelcontextprotocol/server';
import { OctaPointClient } from '@octap/sdk';
import { readFileSync } from 'node:fs';
import * as z from 'zod/v4';
import { resolveCoreConfig } from './config.js';
import {
  CONSOLE_READ,
  CONSOLE_TOOLS,
  registerConsoleTools,
  type ConsoleReads,
  type ConsoleToolName,
} from './console-tools.js';
import {
  INSIGHT_READ,
  INSIGHT_TOOLS,
  registerInsightTools,
  type InsightReads,
  type InsightToolName,
} from './insight-tools.js';
import { BALANCE, OWNERSHIP, TRANSACTION, balanceOf, ownershipOf, transactionOf } from './shapes.js';
import { MemberBindingError, namingToolCalls, registerRead, type Projection, type ToolExtra } from './tool-kit.js';
import { registerResources } from './resources.js';
import { withConsoleLinks, type ConsoleLinksOptions } from './console-links.js';
import { registerConsoleCard } from './console-app.js';
import { withHiddenContacts } from './hidden-contacts.js';
import { DOCS_TOOLS, docPages, registerDocs, type DocsToolName } from './docs.js';
import { registerExportTools, type ExportReads } from './export-tools.js';
import {
  WRITE_TOOLS,
  canServeWrites,
  registerWriteTools,
  type ConfirmedBy,
  type WriteToolName,
} from './write-tools.js';

export type {
  ApiKeyView,
  CampaignDetailView,
  CampaignView,
  ConnectionInfo,
  ConsoleReads,
  ConsoleToolName,
  InvitationView,
  LevelHistoryView,
  MemberDetailView,
  MemberLevelView,
  MembershipView,
  MemberPageView,
  MemberProfileView,
  MemberSearch,
  OrganizationView,
  ProgramView,
  RefundPolicyVersionView,
  RefundPolicyView,
  SignInOriginsView,
  StaffView,
  WebhookDeliveryView,
  WebhookEndpointView,
} from './console-tools.js';
export { isOctaApiError, result, safeError, REQUEST_TIMEOUT_MS } from './tool-kit.js';
export type { ChangeInput, ConsoleWrites, WriteToolName } from './write-tools.js';
export type { InsightReads, InsightToolName } from './insight-tools.js';
export { WRITE_TOOLS } from './write-tools.js';

const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  version: string;
};

export const DEFAULT_LIMIT = 20;
export const MAX_LIMIT = 50;
export const MEMBER_ID = z.string().uuid().describe('Octap organization member UUID');

export const LIMIT_SCHEMA = z
  .number()
  .int()
  .min(1)
  .max(MAX_LIMIT)
  .default(DEFAULT_LIMIT)
  .describe('Maximum number of items to return (1-50, default 20)');

const CURSOR_SCHEMA = z.string().min(1).max(500).optional().describe('nextCursor of the previous page');

export type MemberToolName = 'get_member_balance' | 'list_member_transactions' | 'list_member_vouchers';
export type ToolName =
  MemberToolName | ConsoleToolName | InsightToolName | WriteToolName | DocsToolName | 'export_csv' | 'get_export';
export const MEMBER_TOOLS: MemberToolName[] = [
  'get_member_balance',
  'list_member_transactions',
  'list_member_vouchers',
];
/** Every read tool. Write tools are offered only when asked for (`tools`), to a signed-in user. */
export const ALL_TOOLS: ToolName[] = [
  ...MEMBER_TOOLS,
  ...CONSOLE_TOOLS,
  ...INSIGHT_TOOLS,
  'export_csv',
  'get_export',
  ...DOCS_TOOLS,
];

/** The prompts this server can offer. Each needs certain tools; see `registerPrompts`. */
export type PromptName =
  | 'summarize_member'
  | 'check_member_transactions'
  | 'review_api_keys'
  | 'find_customer'
  | 'review_pending_vouchers'
  | 'check_budget'
  | 'check_webhooks'
  | 'review_console_access'
  | 'draft_voucher'
  | 'decide_pending_vouchers'
  | 'program_summary'
  | 'weekly_report'
  | 'win_back_members'
  | 'debug_integration'
  | 'integrate_sdk';

export type CoreClientLike = Pick<OctaPointClient, 'getBalance' | 'listTransactions' | 'listMemberVouchers'> &
  Partial<ConsoleReads> &
  Partial<InsightReads>;

/** The tools this server offers: the allowed ones the client can actually serve. */
export function offeredTools(client: CoreClientLike, allowed: readonly ToolName[] = ALL_TOOLS): Set<ToolName> {
  const writes = canServeWrites(client);
  return new Set(
    allowed.filter((tool) =>
      (WRITE_TOOLS as string[]).includes(tool)
        ? writes
        : tool in CONSOLE_READ
          ? typeof client[CONSOLE_READ[tool as ConsoleToolName]] === 'function'
          : tool in INSIGHT_READ
            ? typeof client[INSIGHT_READ[tool as InsightToolName]] === 'function'
            : tool === 'export_csv'
              ? typeof (client as Partial<ExportReads>).createExportLink === 'function'
              : tool === 'get_export'
                ? typeof (client as Partial<ExportReads>).getExportJob === 'function'
                : (DOCS_TOOLS as string[]).includes(tool)
                  ? docPages().length > 0
                  : true,
    ),
  );
}

export type ResolveMemberIdContext = Pick<ServerContext, 'http'>;
export type MemberIdResolver = (
  context: ResolveMemberIdContext,
) => string | null | undefined | Promise<string | null | undefined>;

export interface CreateServerOptions {
  client?: CoreClientLike;
  /** Tools to offer. Defaults to every read tool the client can serve; write tools only when listed. */
  tools?: readonly ToolName[];
  /** Prompts to offer, among those whose tools are offered. Defaults to all of those. */
  prompts?: readonly PromptName[];
  /** Shown to the model when it connects, e.g. which persona this session acts as. */
  instructions?: string;
  resolveMemberId?: MemberIdResolver;
  /**
   * Rewrites a tool's value before it is returned. The value may then have any shape, so tools
   * declare no output schema while a projection is set.
   */
  project?: Projection<ToolName>;
  /**
   * Who makes a prepared change: `tool` (default), the model with `confirm_change` once the user agreed;
   * `user`, only the user, from a card the host shows, and the write tools say so (OCT-422).
   */
  confirmedBy?: ConfirmedBy;
  /**
   * Adds links to the OctaP console to every successful answer (`console-links.ts`): the records it
   * names and the page it comes from. The answer's value and output schema do not change.
   */
  consoleLinks?: ConsoleLinksOptions;
  /**
   * Hides every email and phone number from the read tools' answers (`hidden-contacts.ts`), keeping
   * their output schemas. `serve-http` sets it for every host.
   */
  hideContacts?: boolean;
}

export function coreClient(): OctaPointClient {
  const { apiUrl, apiKey } = resolveCoreConfig();
  return new OctaPointClient({ baseUrl: apiUrl, credentials: { apiKey } });
}

export function createServer(options: CreateServerOptions = {}) {
  const named = namingToolCalls(
    new McpServer(
      { name: 'octap', version: packageJson.version },
      options.instructions ? { instructions: options.instructions } : undefined,
    ),
  );
  const hidden = options.hideContacts ? withHiddenContacts(named) : named;
  const server = options.consoleLinks ? withConsoleLinks(hidden, options.consoleLinks) : hidden;
  // The OctaP card (an MCP App) shows those links as buttons, and a prepared change with Confirm.
  if (options.consoleLinks) registerConsoleCard(server);
  const core = options.client ?? coreClient();
  const allowedTools = offeredTools(core, options.tools);
  registerMemberTools(server, core, allowedTools, options.resolveMemberId, options.project);
  registerConsoleTools(server, core, allowedTools, options.project);
  registerResources(server, core as Partial<ConsoleReads>, allowedTools);
  registerExportTools(server, core as Partial<ExportReads>, allowedTools);
  registerDocs(server, allowedTools);
  // The API-key client has none of these reads; each tool checks its own before registering.
  registerInsightTools(server, core as Partial<InsightReads>, allowedTools, options.project);
  if (canServeWrites(core)) registerWriteTools(server, core, allowedTools, options.confirmedBy);
  registerPrompts(server, allowedTools, options.prompts);
  return server;
}

/**
 * The member tools, served by both clients: an API key (stdio) and a signed-in user (`serve-http`).
 * With `resolveMemberId` (a customer-facing embed), the member comes from the request, not the model.
 */
function registerMemberTools(
  server: McpServer,
  core: CoreClientLike,
  allowed: Set<ToolName>,
  resolveMemberId: MemberIdResolver | undefined,
  project: Projection<ToolName> | undefined,
) {
  const memberInput = <Shape extends z.ZodRawShape>(shape: Shape) =>
    resolveMemberId ? z.object(shape).strict() : z.object({ memberId: MEMBER_ID, ...shape }).strict();
  const memberOf = async (args: { memberId?: string }, extra: ToolExtra) => {
    const parsed = MEMBER_ID.safeParse(resolveMemberId ? await resolveMemberId(extra) : args.memberId);
    if (!parsed.success) throw new MemberBindingError();
    return parsed.data;
  };
  const notFound = 'No member with this id in the configured organization.';

  if (allowed.has('get_member_balance')) {
    registerRead<ToolName, { memberId?: string }, z.infer<typeof BALANCE>>(
      server,
      'get_member_balance',
      {
        description:
          'Read confirmed and pending credit balances for a member in the configured organization. ' +
          'Returns confirmedBalance (spendable), pendingEarn (in-flight earns), pendingRedemption (holds), ' +
          'lifetimeEarned, lifetimeRedeemed, and stale indicator.',
        input: memberInput({}),
        output: BALANCE,
        notFound,
        run: async (args, signal, extra) => {
          const memberId = await memberOf(args, extra);
          return balanceOf(await core.getBalance(memberId, { signal }), memberId);
        },
      },
      project,
    );
  }

  if (allowed.has('list_member_transactions')) {
    registerRead<
      ToolName,
      { memberId?: string; limit?: number; cursor?: string },
      { transactions: z.infer<typeof TRANSACTION>[]; nextCursor: string | null }
    >(
      server,
      'list_member_transactions',
      {
        description:
          "List a member's credit transactions, newest first, a page at a time: pass nextCursor back as " +
          'cursor for the next page. pointsAmount is null for pending transactions until settled. For totals ' +
          'or "how active is this member", call get_member_summary instead: never page through this to add up.',
        input: memberInput({ limit: LIMIT_SCHEMA, cursor: CURSOR_SCHEMA }),
        output: z.object({ transactions: z.array(TRANSACTION), nextCursor: z.string().nullable() }),
        notFound,
        run: async (args, signal, extra) => {
          const memberId = await memberOf(args, extra);
          const page = await core.listTransactions(memberId, {
            limit: args.limit ?? DEFAULT_LIMIT,
            ...(args.cursor ? { cursor: args.cursor } : {}),
            signal,
          });
          return { transactions: page.items.map(transactionOf), nextCursor: page.nextCursor ?? null };
        },
      },
      project,
    );
  }

  if (allowed.has('list_member_vouchers')) {
    registerRead<ToolName, { memberId?: string; limit?: number }, { vouchers: z.infer<typeof OWNERSHIP>[] }>(
      server,
      'list_member_vouchers',
      {
        description:
          'List recent voucher ownerships for a member in the configured organization. ' +
          'Voucher serial codes are intentionally omitted for security.',
        input: memberInput({ limit: LIMIT_SCHEMA }),
        output: z.object({ vouchers: z.array(OWNERSHIP) }),
        notFound,
        run: async (args, signal, extra) => {
          const memberId = await memberOf(args, extra);
          // Core's route has no limit yet, so the newest are kept here.
          const rows = await core.listMemberVouchers(memberId, { signal });
          return { vouchers: rows.slice(0, args.limit ?? DEFAULT_LIMIT).map(ownershipOf) };
        },
      },
      project,
    );
  }
}

const MEMBER_ID_ARGS = z.object({ memberId: MEMBER_ID });

/**
 * The `integrate_sdk` checklist (OCT-433). Each step names the tool that checks it, what counts as done,
 * who fixes it when it is not (an Owner for what only an Owner can do), and the docs page to follow.
 */
export function integrateSdkText(tools: ReadonlySet<ToolName>): string {
  const testDelivery = tools.has('send_test_webhook')
    ? 'If there is an ACTIVE endpoint, offer to send it a test event with send_test_webhook (only once I agree), ' +
      'then read the delivery with list_webhook_deliveries. '
    : 'If there is an ACTIVE endpoint, read its latest deliveries with list_webhook_deliveries. ';
  const sandboxTry = tools.has('sandbox_earn')
    ? 'If nothing has arrived yet and the plan includes Sandbox keys, offer to show a first earn end to end with ' +
      'sandbox_earn for a test member ' +
      '(only once I agree; test points only), then find it with search_request_logs. '
    : '';
  const steps = [
    '1. API key: list_api_keys. Done when there is an ACTIVE key. A SANDBOX write key is enough to start when ' +
      'the plan includes Sandbox keys; I ' +
      'create it myself in the console (API keys, environment SANDBOX), where its secret is shown once: never ask ' +
      'me to paste it here. Going live needs a LIVE key, and only an Owner can create a LIVE key with the write ' +
      'scope. Docs: concepts/api-keys-and-scopes, get-started/installation.',
    '2. First request: search_request_logs for the last 7 days (environment SANDBOX while testing), and ' +
      `get_api_errors if any failed. ${sandboxTry}Done when calls arrive and succeed. For a failing call, explain ` +
      'the error from get_request_log and the fix. Docs: get-started/backend-quickstart, reference/node/errors, ' +
      'concepts/idempotency-and-recovery.',
    '3. Program: get_program' +
      (tools.has('get_budget') ? ' and get_budget' : '') +
      '. Done when the program is ACTIVE' +
      (tools.has('get_budget') ? ' and budget remains' : '') +
      '. If it is not, an Owner has to set it up or top it up in the console. Docs: concepts/issuance-budget.',
    '4. Webhook endpoint: list_webhook_endpoints. Done when an ACTIVE endpoint exists. If there is none, say that ' +
      'an Owner registers it in the console under Webhooks, and that our server must verify each signature with ' +
      'the secret shown once at registration. Docs: guides/receive-webhooks, reference/webhook-events.',
    `5. Deliveries: ${testDelivery}Done when the latest delivery is DELIVERED. A 401 or 400 from our receiver ` +
      'means it rejected the signature (wrong secret, or the body was parsed before verifying); a timeout or 5xx ' +
      'means it is down or too slow. Docs: guides/receive-webhooks, reference/node/webhooks.',
  ];
  return (
    'Help me integrate OctaP. Check our setup with the OctaP tools, step by step:\n' +
    steps.join('\n') +
    '\nThen answer with one line per step: done, missing or failing; for each one that is not done, what to do ' +
    'next, who does it (me or an Owner), and the docs link. Read a page with read_doc before quoting it, and ' +
    "give its url. Don't guess: if a tool is refused, say which step could not be checked."
  );
}

function userMessage(text: string) {
  return { messages: [{ role: 'user' as const, content: { type: 'text' as const, text } }] };
}

/**
 * Persona prompts (OCT-294). They guide the answer; they are not access control. A prompt is
 * offered only when every tool it relies on is, and `allowedPrompts` (the persona's) allows it.
 */
function registerPrompts(server: McpServer, tools: Set<ToolName>, allowedPrompts?: readonly PromptName[]) {
  const offers = (prompt: PromptName, ...needed: ToolName[]) =>
    (!allowedPrompts || allowedPrompts.includes(prompt)) && needed.every((tool) => tools.has(tool));
  // Prompts mention campaigns (OCT-340) only when the session can read them.
  const campaigns = tools.has('list_campaigns');

  if (offers('summarize_member', 'get_member_balance', 'list_member_transactions', 'list_member_vouchers')) {
    server.registerPrompt(
      'summarize_member',
      {
        title: "Summarize a member's activity",
        description: 'Balance, recent points activity and vouchers held, as a short summary.',
        argsSchema: MEMBER_ID_ARGS,
      },
      ({ memberId }) =>
        userMessage(
          `Summarize member ${memberId} for me: their confirmed and pending points, what they earned and ` +
            'redeemed recently, and which vouchers they hold and whether they used them. ' +
            (tools.has('get_member_summary')
              ? 'Start with get_member_summary for their totals (last 30 days and since they joined); do not page ' +
                'through their transactions to add them up. '
              : '') +
            'Use only the OctaP ' +
            "tools, keep it under 10 lines, and say plainly if something couldn't be read.",
        ),
    );
  }

  if (offers('check_member_transactions', 'get_member_balance', 'list_member_transactions')) {
    server.registerPrompt(
      'check_member_transactions',
      {
        title: "Check a member's transactions",
        description: 'Find pending or failed points transactions for one member, to debug an integration.',
        argsSchema: MEMBER_ID_ARGS,
      },
      ({ memberId }) =>
        userMessage(
          `Check member ${memberId}'s recent points transactions. List any that are still PENDING or failed, ` +
            'with their type, amount and time, and say whether the balance is consistent with them. Use only ' +
            'the OctaP tools.',
        ),
    );
  }

  if (offers('review_api_keys', 'list_api_keys')) {
    server.registerPrompt(
      'review_api_keys',
      {
        title: 'Review API keys',
        description: 'Spot API keys that were never used, are stale, or have write access.',
      },
      () =>
        userMessage(
          "Review my organization's API keys. Point out keys that were never used, keys not used in the last " +
            '30 days, and keys with write access, and suggest which ones to revoke. Use only the OctaP tools.',
        ),
    );
  }

  if (offers('find_customer', 'find_member', 'get_member')) {
    server.registerPrompt(
      'find_customer',
      {
        title: 'Find a customer',
        description: 'Look a customer up by name, email or phone, then summarize them.',
        argsSchema: z.object({ who: z.string().min(1).max(100).describe('A name, email or phone number') }),
      },
      ({ who }) =>
        userMessage(
          `Find the customer "${who}" with find_member. If several ` +
            'match, list them and ask which one. Then use get_member with their transactions and vouchers to ' +
            'summarize their points, recent activity and vouchers held, in under 10 lines. Use only the OctaP tools.',
        ),
    );
  }

  if (offers('review_pending_vouchers', 'list_vouchers', 'get_voucher')) {
    server.registerPrompt(
      'review_pending_vouchers',
      {
        title: 'Review vouchers waiting for approval',
        description: 'What waits for an Owner, and anything to check before approving it.',
      },
      () =>
        userMessage(
          'List the vouchers waiting for approval (list_vouchers with status PENDING_APPROVAL). For each, read it ' +
            'with get_voucher and summarize what the customer gets, the points cost, supply and dates, and flag ' +
            'anything worth checking (very low points cost, no supply limit, expiring within a week). Use only ' +
            'the OctaP tools; you cannot approve anything from here.',
        ),
    );
  }

  if (offers('check_budget', 'get_budget')) {
    server.registerPrompt(
      'check_budget',
      {
        title: 'Check our points budget',
        description: 'How much points budget is left, and whether a top-up is needed soon.',
      },
      () =>
        userMessage(
          'Check our points issuance budget with get_budget: how much is left, the share used, any low-budget ' +
            'warning, and whether one shard is close to running out. Say plainly whether we should ask for a ' +
            'top-up. Use only the OctaP tools.',
        ),
    );
  }

  if (offers('check_webhooks', 'list_webhook_endpoints', 'list_webhook_deliveries')) {
    server.registerPrompt(
      'check_webhooks',
      {
        title: 'Why did my webhooks fail?',
        description: 'Failed or retrying webhook deliveries, grouped by endpoint, with the likely cause.',
      },
      () =>
        userMessage(
          'Check our webhooks: list the endpoints, then the deliveries that are DEAD_LETTER or still PENDING. ' +
            'Group them by endpoint and event type, and explain the likely cause from the last HTTP status and ' +
            'error (e.g. 401 means our receiver rejected the signature). Use only the OctaP tools.',
        ),
    );
  }

  if (offers('program_summary', 'get_program_analytics')) {
    server.registerPrompt(
      'program_summary',
      {
        title: 'How is our program doing?',
        description: 'Points, members and vouchers over a period, compared with the period before.',
        argsSchema: z.object({
          days: z
            .string()
            .regex(/^\d{1,3}$/)
            .optional()
            .describe('Days to look back, default 7'),
        }),
      },
      ({ days }) =>
        userMessage(
          (tools.has('get_program_insights')
            ? `Summarize how our loyalty program did over the last ${days ?? '7'} days with get_program_insights, ` +
              'which already compares it with the same length of time before it, and explain its signals. Cover '
            : `Summarize how our loyalty program did over the last ${days ?? '7'} days with get_program_analytics, and ` +
              'compare it with the same length of time before it: ') +
            'points earned and redeemed, active versus enrolled ' +
            'members, and vouchers claimed, redeemed and expired unused. Point out anything that changed a lot. ' +
            (campaigns
              ? 'Also name the campaigns that were live in that time (list_campaigns) and their earn boost. '
              : '') +
            'Use only the OctaP tools, and keep it under 12 lines.',
        ),
    );
  }

  if (offers('weekly_report', 'get_program_insights')) {
    server.registerPrompt(
      'weekly_report',
      {
        title: 'Weekly report',
        description: 'The last 7 days against the 7 before: points, members, vouchers, campaigns and what to watch.',
        argsSchema: z.object({}),
      },
      () =>
        userMessage(
          'Write our weekly loyalty report. Start with get_program_insights for the last 7 days (it compares them ' +
            'with the 7 days before). ' +
            (tools.has('get_campaign_performance') ? 'Add get_campaign_performance for the same days. ' : '') +
            (tools.has('get_voucher_performance') ? 'Add get_voucher_performance for the top vouchers. ' : '') +
            'Report points earned and redeemed with the change in %, active members, vouchers claimed and redeemed, ' +
            'and explain every signal (budget days left, vouchers expiring, lapsing members) with its numbers. End ' +
            "with up to three things to do this week. Use the organization's time zone and currency " +
            '(get_connection). Do not list individual transactions. Keep it under 15 lines.',
        ),
    );
  }

  if (offers('win_back_members', 'get_member_segments', 'get_program_insights')) {
    server.registerPrompt(
      'win_back_members',
      {
        title: 'Win back quiet members',
        description: 'How many members are lapsing or dormant, and a campaign to bring them back.',
        argsSchema: z.object({}),
      },
      () =>
        userMessage(
          'Find out how many of our members are slipping away with get_member_segments (active, lapsing, dormant, ' +
            'never transacted), and check the trend with get_program_insights. Then suggest one re-engagement ' +
            'campaign: who it targets, the earn boost or voucher, its dates, and what success would look like in ' +
            'numbers. Only suggest it: do not create anything unless I ask, and then only with create_campaign and ' +
            'my confirmation.',
        ),
    );
  }

  if (offers('debug_integration', 'get_api_errors', 'search_request_logs', 'get_request_log')) {
    server.registerPrompt(
      'debug_integration',
      {
        title: 'Why are my API calls failing?',
        description: 'Failing calls grouped by cause, with the likely fix for each.',
      },
      () =>
        userMessage(
          'Find out why our API calls are failing. Start with get_api_errors for the last 24 hours, then for the ' +
            'most frequent groups read one call with get_request_log. For each, say which route and API key, the ' +
            'error, the likely cause (for example a 401 is a wrong or revoked key, a 409 a reused idempotency key) ' +
            'and what to change in our integration. Use only the OctaP tools.',
        ),
    );
  }

  // A guided integration check (OCT-433): what is set up, what is missing, who fixes it, and the docs page.
  if (
    offers(
      'integrate_sdk',
      'read_doc',
      'list_api_keys',
      'search_request_logs',
      'get_program',
      'list_webhook_endpoints',
      'list_webhook_deliveries',
      'get_api_errors',
      'get_request_log',
    )
  ) {
    server.registerPrompt(
      'integrate_sdk',
      {
        title: 'Help me integrate OctaP',
        description:
          'Checks the integration step by step (key, first request, program, webhooks) and says what is missing, who fixes it, and which docs page to follow.',
        argsSchema: z.object({}),
      },
      () => userMessage(integrateSdkText(tools)),
    );
  }

  // Write prompts (OCT-314): offered only to a connection allowed to make changes, as their tools are.
  if (offers('draft_voucher', 'create_voucher', 'confirm_change')) {
    server.registerPrompt(
      'draft_voucher',
      {
        title: 'Create a voucher from a description',
        description: 'Turn a sentence such as "10% off drinks for 200 points until Tet" into a draft voucher.',
        argsSchema: z.object({ description: z.string().min(1).max(1000).describe('What the voucher should be') }),
      },
      ({ description }) =>
        userMessage(
          `Create a draft voucher from this description: "${description}". Work out the code, title, points ` +
            'cost, discount and dates; ask me for anything you cannot tell rather than guessing a price or a ' +
            'date. ' +
            (campaigns
              ? 'If it is part of a promotion, check list_campaigns and offer to put it in a campaign that is not ' +
                'over (campaignId). '
              : '') +
            'Then call create_voucher, show me its summary word for word, and call confirm_change only if ' +
            'I agree. It stays a draft: do not activate it unless I ask.',
        ),
    );
  }

  if (
    offers(
      'decide_pending_vouchers',
      'list_vouchers',
      'get_voucher',
      'approve_voucher',
      'reject_voucher',
      'confirm_change',
    )
  ) {
    server.registerPrompt(
      'decide_pending_vouchers',
      {
        title: 'Approve what waits for me',
        description: 'Go through the vouchers waiting for approval, and approve or reject each one with me.',
      },
      () =>
        userMessage(
          'List the vouchers waiting for my approval (list_vouchers with status PENDING_APPROVAL). For each one, ' +
            'read it with get_voucher, summarize what the customer gets, the points cost, supply and dates, and ' +
            'flag anything worth checking. Ask me whether to approve or reject it (and why, if rejecting), then ' +
            'prepare that with approve_voucher or reject_voucher, show me the summary and call confirm_change ' +
            'only once I agree. One voucher at a time.',
        ),
    );
  }

  if (offers('review_console_access', 'list_staff', 'list_invitations')) {
    server.registerPrompt(
      'review_console_access',
      {
        title: 'Who has access to our console?',
        description: 'Owners and Business Developers, suspended staff, and pending invitations.',
      },
      () =>
        userMessage(
          'Who can sign in to our console? List the Owners and Business Developers and their status, then the ' +
            'pending or expired invitations. Point out anything unusual, like a pending invitation that is ' +
            'about to expire. Use only the OctaP tools.',
        ),
    );
  }
}
