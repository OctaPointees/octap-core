import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { CARD_TOOL_META } from './console-app.js';
import { WRITE_TOOLS } from './write-tools.js';

/**
 * Links from a tool's answer to the page of the OctaP console that shows the same thing, so an MCP
 * host's user can open it with one click (a member, a voucher, a batch, a campaign, or the page a read
 * comes from). The console opens `/organizations/<organization id>/…` and moves it to the
 * organization's slug itself, so a link never needs the slug and keeps working after it changes.
 *
 * The links are a `consoleLinks` field of the answer's structured content, whose output schema gains that
 * one optional field: a host such as Claude Code gives the model the structured content, and a host that
 * draws MCP Apps gives it to the OctaP card, which shows the links as buttons, while its model reads the
 * text, which has no links to repeat.
 */
export interface ConsoleLinksOptions {
  /** The console's base URL, e.g. `https://dash.octap.biz`. */
  consoleUrl: string;
  /** The organization the session is signed in to. */
  organizationId: string;
}

export interface ConsoleLink {
  label: string;
  url: string;
}

/** At most this many links to single records per answer; the page link comes on top. */
export const MAX_RECORD_LINKS = 10;

/** The field the links are in. */
export const CONSOLE_LINKS_FIELD = 'consoleLinks';

/** The links field, declared on every output schema while console links are on. */
export const CONSOLE_LINKS_SCHEMA = z
  .array(z.object({ label: z.string(), url: z.string() }))
  .optional()
  .describe('Pages of the OctaP console that show the records this answer names');

/** A field of the answer, as text, or undefined. */
const textOf = (value: unknown, field: string): string | undefined => {
  const found = value && typeof value === 'object' ? (value as Record<string, unknown>)[field] : undefined;
  return typeof found === 'string' && found ? found : undefined;
};

/**
 * The console page each read comes from. Tools that are not listed get record links only. A path may
 * depend on the answer, to open the very thing it is about.
 */
const PAGE_OF: Readonly<Record<string, { path: string | ((value: unknown) => string); label: string }>> = {
  find_member: { path: 'members', label: 'Members' },
  get_member: { path: 'members', label: 'Members' },
  get_members: { path: 'members', label: 'Members' },
  get_member_balance: { path: 'members', label: 'Members' },
  list_member_transactions: { path: 'members', label: 'Members' },
  list_member_vouchers: { path: 'members', label: 'Members' },
  top_members: { path: 'members', label: 'Members' },
  list_member_segment: { path: 'members', label: 'Members' },
  list_vouchers: { path: 'vouchers', label: 'Vouchers' },
  get_voucher: { path: 'vouchers', label: 'Vouchers' },
  get_voucher_performance: { path: 'vouchers', label: 'Vouchers' },
  preview_voucher_plan: { path: 'vouchers', label: 'Vouchers' },
  list_voucher_batches: { path: 'vouchers/imports', label: 'Voucher imports' },
  get_voucher_batch: { path: 'vouchers/imports', label: 'Voucher imports' },
  list_campaigns: { path: 'campaigns', label: 'Campaigns' },
  get_campaign: { path: 'campaigns', label: 'Campaigns' },
  get_campaign_performance: { path: 'campaigns', label: 'Campaigns' },
  list_transactions: { path: 'transactions', label: 'Transactions' },
  get_program_insights: { path: 'insights', label: 'Insights' },
  get_program_analytics: { path: 'insights', label: 'Insights' },
  get_member_segments: { path: 'insights', label: 'Insights' },
  get_member_summary: { path: 'insights', label: 'Insights' },
  get_membership: { path: 'membership', label: 'Membership levels' },
  get_member_level: { path: 'membership', label: 'Membership levels' },
  search_request_logs: { path: 'request-log', label: 'Request log' },
  get_request_log: { path: 'request-log', label: 'Request log' },
  get_api_errors: { path: 'request-log', label: 'Request log' },
  get_api_usage: { path: 'request-log', label: 'Request log' },
  list_api_keys: { path: 'api-keys', label: 'API keys' },
  list_webhook_endpoints: { path: 'webhooks', label: 'Webhooks' },
  list_webhook_deliveries: { path: 'webhooks', label: 'Webhooks' },
  get_audit_log: { path: 'audit', label: 'Audit log' },
  list_sealed_records: { path: 'audit?tab=sealed', label: 'Sealed records' },
  // The day itself (`SEALED_DAY_PARAM` of the console's Audit page).
  verify_sealed_record: {
    path: (value) => {
      const day = textOf(value, 'periodId');
      return day && SAFE_ID.test(day) ? `audit?tab=sealed&day=${day}` : 'audit?tab=sealed';
    },
    label: 'Sealed record',
  },
  // The trace itself (`TRACE_PARAM` of the console's Request log), so the user needn't search again.
  trace_key: {
    path: (value) => {
      const key = textOf(value, 'key');
      return key ? `request-log?trace=${encodeURIComponent(key)}` : 'request-log';
    },
    label: 'Trace',
  },
  list_mcp_tool_calls: { path: 'mcp-apps', label: 'Connected MCP apps' },
  get_connection: { path: 'mcp-apps', label: 'Connected MCP apps' },
  list_staff: { path: 'team', label: 'Team' },
  list_invitations: { path: 'team', label: 'Team' },
  get_organization: { path: 'settings', label: 'Settings' },
  get_sign_in_origins: { path: 'settings', label: 'Settings' },
  get_refund_policy: { path: 'settings', label: 'Settings' },
  get_refund_policy_history: { path: 'settings', label: 'Settings' },
  get_export: { path: 'exports', label: 'Exports' },
  export_csv: { path: 'exports', label: 'Exports' },
};

/** A record's id field, the page that opens it, and what it is called. */
const RECORDS: ReadonlyArray<{
  key: string;
  noun: string;
  path: (id: string) => string;
  names: readonly string[];
}> = [
  { key: 'memberId', noun: 'Member', path: (id) => `members?open=${id}`, names: ['displayName', 'name'] },
  { key: 'voucherId', noun: 'Voucher', path: (id) => `vouchers?open=${id}`, names: ['title', 'code'] },
  { key: 'batchId', noun: 'Voucher import', path: (id) => `vouchers/imports/${id}`, names: ['name'] },
  { key: 'campaignId', noun: 'Campaign', path: (id) => `campaigns/${id}`, names: ['name'] },
];

/** Ids are uuids or similar opaque tokens; anything else is not linked. */
const SAFE_ID = /^[A-Za-z0-9_-]{1,100}$/;

function pageUrl(options: ConsoleLinksOptions, path: string): string {
  const base = options.consoleUrl.replace(/\/+$/, '');
  return `${base}/organizations/${encodeURIComponent(options.organizationId)}/${path}`;
}

/**
 * The console links for one tool answer: up to `MAX_RECORD_LINKS` records it names (in the order they
 * appear, each once), then the page the read comes from. An answer that names nothing linkable, from
 * a tool with no page, has none.
 */
export function consoleLinksFor(tool: string, value: unknown, options: ConsoleLinksOptions): ConsoleLink[] {
  const links: ConsoleLink[] = [];
  const seen = new Set<string>();
  const visit = (item: unknown, depth: number): void => {
    if (links.length >= MAX_RECORD_LINKS || depth > 6 || !item || typeof item !== 'object') return;
    if (Array.isArray(item)) {
      for (const entry of item) visit(entry, depth + 1);
      return;
    }
    const record = item as Record<string, unknown>;
    for (const kind of RECORDS) {
      const id = record[kind.key];
      if (typeof id !== 'string' || !SAFE_ID.test(id) || seen.has(`${kind.key}:${id}`)) continue;
      const name = kind.names.map((field) => record[field]).find((field) => typeof field === 'string' && field);
      // A record with no name is linked only when it is what the answer is about (its id at the top, as in
      // get_member_balance); a bare reference inside a list (a transaction's memberId) is not, or a list of
      // transactions would give ten "Member <uuid>" buttons.
      if (!name && depth > 0) continue;
      seen.add(`${kind.key}:${id}`);
      links.push({
        label: name ? `${kind.noun} "${String(name)}"` : `This ${kind.noun.toLowerCase()}`,
        url: pageUrl(options, kind.path(id)),
      });
      if (links.length >= MAX_RECORD_LINKS) return;
    }
    for (const field of Object.values(record)) visit(field, depth + 1);
  };
  visit(value, 0);
  const page = PAGE_OF[tool];
  if (page) {
    const path = typeof page.path === 'function' ? page.path(value) : page.path;
    links.push({ label: `${page.label} page`, url: pageUrl(options, path) });
  }
  return links;
}

interface ToolAnswer {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: unknown;
}

/** The value a successful answer carries: its structured content, or the JSON of its first text. */
function valueOf(answer: ToolAnswer): unknown {
  if (answer.structuredContent !== undefined) return answer.structuredContent;
  const first = answer.content?.[0];
  if (first?.type !== 'text' || typeof first.text !== 'string') return undefined;
  try {
    return JSON.parse(first.text) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Adds console links to every successful answer of every tool registered on `server` after this
 * call: a `consoleLinks` field in its structured content (in its JSON text only when it has none), declared on its output
 * schema. An error answer, or an answer that is not a JSON object, is left as it is. Apply it before
 * any tool is registered, like `namingToolCalls`.
 */
export function withConsoleLinks(server: McpServer, options: ConsoleLinksOptions): McpServer {
  const register = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
  server.registerTool = ((
    name: string,
    config: { outputSchema?: unknown },
    handler: (...args: unknown[]) => unknown,
  ) => {
    const schema = config?.outputSchema as { extend?: (shape: Record<string, unknown>) => unknown } | undefined;
    const extended =
      schema && typeof schema.extend === 'function'
        ? { ...config, outputSchema: schema.extend({ [CONSOLE_LINKS_FIELD]: CONSOLE_LINKS_SCHEMA }) }
        : config;
    // The tools whose answers the OctaP card (`console-app.ts`) has something for: console links, or a
    // change to confirm. Hosts with MCP Apps draw it; the others ignore `_meta.ui`.
    const card = name in PAGE_OF || (WRITE_TOOLS as string[]).includes(name);
    const existing = (config as { _meta?: Record<string, unknown> })._meta;
    const declared = card ? { ...extended, _meta: { ...existing, ...CARD_TOOL_META } } : extended;
    return register(name, declared, async (...args: unknown[]) => {
      const answer = (await handler(...args)) as ToolAnswer;
      if (!answer || answer.isError || !Array.isArray(answer.content)) return answer;
      const value = valueOf(answer);
      if (!value || typeof value !== 'object' || Array.isArray(value)) return answer;
      const links = consoleLinksFor(name, value, options);
      if (links.length === 0) return answer;
      const linked = { ...(value as Record<string, unknown>), [CONSOLE_LINKS_FIELD]: links };
      // The structured content only. A host that draws MCP Apps gives it to the card, not to the model
      // (the model reads the text), so the model has no link to repeat under the card; a host without
      // MCP Apps, such as Claude Code, gives the model the structured content, links included. An
      // answer with no structured content gets them in its JSON text.
      if (answer.structuredContent !== undefined) return { ...answer, structuredContent: linked };
      const [first, ...rest] = answer.content;
      return first?.type === 'text'
        ? { ...answer, content: [{ ...first, text: JSON.stringify(linked, null, 2) }, ...rest] }
        : answer;
    });
  }) as unknown as McpServer['registerTool'];
  return server;
}
