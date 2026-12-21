import type { PromptName, ToolName } from './server.js';
import type { ConfirmedBy } from './write-tools.js';

/** The organization personas Core puts on an MCP access token. */
export type Persona = 'BUSINESS_OWNER' | 'BUSINESS_DEVELOPER';

/**
 * Which tools each persona sees (OCT-294), in one place so it is easy to review.
 *
 * This map is for relevance, not security. Core is the authority: every tool call goes to the
 * console routes with the user's own token, and Core checks the organization, the read-only rule
 * and the persona again. A wrong entry here can show a tool Core then refuses (403); it can never
 * read more than Core allows.
 *
 * - Business Developer: integration work. The organization, members and what they hold (to debug
 *   what an integration sent), the voucher catalog and batches, the budget, API keys, webhook
 *   endpoints and deliveries, the developer docs, and the audit log's integration entries (Core
 *   filters those to API keys and webhooks for a Developer, OCT-433). Every Developer tool reads a
 *   route Core opens to both personas, or the docs, which need no route.
 * - Business Owner: in Core an Owner can do everything a Developer can, so the Owner set holds every
 *   Developer tool, plus the reads Core keeps for Owners: the refund policy and its history, staff,
 *   invitations, and what assistants did.
 */
export const DEVELOPER_TOOLS: readonly ToolName[] = [
  'get_connection',
  'get_organization',
  // Which pages may receive a customer's sign-in: Core opens the read to both personas. No tool changes it.
  'get_sign_in_origins',
  'find_member',
  'get_member',
  'get_members',
  'get_member_balance',
  'list_member_transactions',
  'list_member_vouchers',
  'list_vouchers',
  'get_voucher',
  'list_voucher_batches',
  'get_voucher_batch',
  'get_budget',
  'list_api_keys',
  'list_webhook_endpoints',
  'list_webhook_deliveries',
  // Campaigns and the program (OCT-340, OCT-314 part 3): Core opens their reads to both personas.
  'list_campaigns',
  'get_campaign',
  'get_program',
  // Insight reads (OCT-314 part 2): Core opens them to both personas.
  'list_transactions',
  'get_program_analytics',
  'search_request_logs',
  'get_request_log',
  'get_api_errors',
  'get_api_usage',
  // Summaries and performance reads: Core opens them to both personas.
  'get_program_insights',
  'get_voucher_performance',
  'get_campaign_performance',
  'get_member_segments',
  'get_member_summary',
  // A CSV download link; Core decides which datasets each persona may export. A large file is made in
  // the background, and get_export gives its link (OCT-402).
  'export_csv',
  'get_export',
  // Which members (OCT-376).
  'top_members',
  'list_member_segment',
  // Checks a voucher plan without creating it (OCT-420): Core opens it to both personas.
  'preview_voucher_plan',
  // Membership levels (OCT-425): Core opens their reads to both personas.
  'get_membership',
  'get_member_level',
  // The developer docs, and the audit log's integration entries (OCT-433): Core filters the log for a
  // Developer; the Owner's call reads every entry.
  'search_docs',
  'read_doc',
  'get_audit_log',
  // Trace (T-C4): Core opens it to both personas.
  'trace_key',
];

export const OWNER_TOOLS: readonly ToolName[] = [
  ...DEVELOPER_TOOLS,
  'get_refund_policy',
  'get_refund_policy_history',
  'list_staff',
  'list_invitations',
  // Owner-only in Core: what assistants did.
  'list_mcp_tool_calls',
  // Owner-only in Core: the sealed records (OCT-77), like the audit log they seal.
  'list_sealed_records',
  'verify_sealed_record',
];

export const PERSONA_TOOLS: Readonly<Record<Persona, readonly ToolName[]>> = {
  BUSINESS_OWNER: OWNER_TOOLS,
  BUSINESS_DEVELOPER: DEVELOPER_TOOLS,
};

/**
 * Write tools (OCT-314), offered only to a connection the user allowed to make changes (`mcp:write`).
 * Both personas draft vouchers and batches, edit them, take them back and activate them (a Developer's
 * activation goes to an Owner where approval is on), archive batches, rename and revoke read-only API
 * keys, and replay a failed webhook delivery; a Developer submits a draft to an Owner. Both create a
 * campaign as a draft and activate or archive its vouchers; activating, pausing, resuming, ending and
 * archiving the campaign itself, and pausing or resuming its vouchers, are an Owner's (OCT-340). Pausing,
 * deciding an approval, members, the refund policy, settings, the organization's display and webhook
 * endpoints are an Owner's. As with reads, Core checks the persona again on every write.
 */
export const DEVELOPER_WRITE_TOOLS: readonly ToolName[] = [
  'create_voucher',
  'update_voucher',
  'submit_voucher',
  'withdraw_voucher',
  'activate_voucher',
  'import_vouchers',
  'activate_voucher_batch',
  'archive_voucher_batch',
  'create_campaign',
  'activate_campaign_vouchers',
  'archive_campaign_vouchers',
  'rename_api_key',
  'revoke_api_key',
  'replay_webhook_delivery',
  'replay_webhook_deliveries',
  'send_test_webhook',
  // The sandbox (OCT-433): test points only, never live ones.
  'sandbox_earn',
  'sandbox_redeem',
  'reset_sandbox',
  'confirm_change',
];

export const OWNER_WRITE_TOOLS: readonly ToolName[] = [
  'create_voucher',
  'update_voucher',
  'withdraw_voucher',
  'activate_voucher',
  'pause_voucher',
  'approve_voucher',
  'reject_voucher',
  'import_vouchers',
  'activate_voucher_batch',
  'pause_voucher_batch',
  'resume_voucher_batch',
  'archive_voucher_batch',
  'create_campaign',
  'activate_campaign',
  'pause_campaign',
  'resume_campaign',
  'activate_campaign_vouchers',
  'pause_campaign_vouchers',
  'resume_campaign_vouchers',
  'archive_campaign_vouchers',
  'update_member_details',
  'rename_api_key',
  'revoke_api_key',
  'set_refund_policy',
  'set_voucher_approval_required',
  'update_organization_display',
  'enable_webhook_endpoint',
  'disable_webhook_endpoint',
  'set_webhook_endpoint_events',
  'replay_webhook_delivery',
  'replay_webhook_deliveries',
  'send_test_webhook',
  // The sandbox (OCT-433): test points only, never live ones.
  'sandbox_earn',
  'sandbox_redeem',
  'reset_sandbox',
  'confirm_change',
];

export const PERSONA_WRITE_TOOLS: Readonly<Record<Persona, readonly ToolName[]>> = {
  BUSINESS_OWNER: OWNER_WRITE_TOOLS,
  BUSINESS_DEVELOPER: DEVELOPER_WRITE_TOOLS,
};

/**
 * Which prompts each persona sees. A prompt is also offered only when its tools are. The approval,
 * budget and access reviews are an Owner's job.
 */
export const DEVELOPER_PROMPTS: readonly PromptName[] = [
  'find_customer',
  'check_member_transactions',
  'summarize_member',
  'review_api_keys',
  'check_webhooks',
  'program_summary',
  'weekly_report',
  'debug_integration',
  'integrate_sdk',
  // Offered only with the write tools they use (OCT-314).
  'draft_voucher',
];

export const OWNER_PROMPTS: readonly PromptName[] = [
  ...DEVELOPER_PROMPTS,
  'win_back_members',
  'review_pending_vouchers',
  'check_budget',
  'review_console_access',
  'decide_pending_vouchers',
];

export const PERSONA_PROMPTS: Readonly<Record<Persona, readonly PromptName[]>> = {
  BUSINESS_OWNER: OWNER_PROMPTS,
  BUSINESS_DEVELOPER: DEVELOPER_PROMPTS,
};

const PERSONA_LABEL: Readonly<Record<Persona, string>> = {
  BUSINESS_OWNER: 'Business Owner',
  BUSINESS_DEVELOPER: 'Business Developer',
};

function isPersona(value: string): value is Persona {
  return Object.hasOwn(PERSONA_TOOLS, value);
}

/**
 * The persona's tools, with its write tools when the connection may make changes. An unknown persona
 * gets only `get_connection`, never more.
 */
export function toolsForPersona(persona: string, canWrite = false): readonly ToolName[] {
  if (!isPersona(persona)) return ['get_connection'];
  return canWrite ? [...PERSONA_TOOLS[persona], ...PERSONA_WRITE_TOOLS[persona]] : PERSONA_TOOLS[persona];
}

/** The persona's prompts. An unknown persona gets none. */
export function promptsForPersona(persona: string): readonly PromptName[] {
  return isPersona(persona) ? PERSONA_PROMPTS[persona] : [];
}

/** Server instructions for a session. The persona comes from Core's token check, never from the model. */
export function instructionsForPersona(persona: string, canWrite = false, confirmedBy: ConfirmedBy = 'tool'): string {
  const role = isPersona(persona) ? PERSONA_LABEL[persona] : 'an unrecognized role';
  const access = !canWrite
    ? 'Every tool reads that organization only, and every tool is read-only.'
    : confirmedBy === 'user'
      ? 'Every tool works on that organization only. A tool such as create_voucher only prepares a change; ' +
        'the user sees it as a card and makes it by pressing Confirm. You cannot make a change yourself.'
      : 'Every tool works on that organization only. Changes take two steps: a tool such as create_voucher ' +
        'only prepares a change and returns a summary; show that summary to the user word for word, and call ' +
        'confirm_change only after they clearly agree. Never confirm a change on your own initiative.';
  return (
    `This session is signed in to one OctaP organization as ${role}. ${access} Call get_connection to ` +
    'see which organization it is. To look a customer up by name, email or phone, start with ' +
    'find_member. Answer from tool results only; if a tool is refused or fails, say so instead of guessing.'
  );
}
