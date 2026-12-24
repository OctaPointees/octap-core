import type { McpServer } from '@modelcontextprotocol/server';
import { randomUUID } from 'node:crypto';
import type { VoucherDto } from '@octap/sdk';
import * as z from 'zod/v4';
import type { PreparedChange } from './console-client.js';
import {
  CAMPAIGN,
  VOUCHER_DETAIL,
  campaignOf,
  campaignOver,
  voucherDetailOf,
  type CampaignView,
  type ConsoleReads,
} from './console-tools.js';
import { changeView } from './change-view.js';
import {
  combineSignal,
  isOctaApiError,
  isoAtOffset,
  nullableNumber,
  nullableString,
  result,
  type ToolExtra,
} from './tool-kit.js';

interface RequestOptions {
  signal?: AbortSignal;
}

/** A change to prepare: the console route, its body, and what it does in words. */
export interface ChangeInput {
  method: PreparedChange['method'];
  path: string;
  body: Record<string, unknown>;
  summary: string;
  /** The record a change edits, as it is now: the card reads the offer the body leaves as it is. Not sent to Core. */
  current?: Record<string, unknown>;
}

/**
 * What the write tools need from Core (OCT-314). Preparing stores the change and changes nothing;
 * applying sends it with its confirmation id, and Core makes it once.
 */
export interface ConsoleWrites {
  /** A console path of the connected organization: `organizationPath('/vouchers')`. */
  organizationPath(suffix?: string): string;
  /** Reads one voucher, to describe it before changing it. */
  consoleVoucher(voucherId: string, options?: RequestOptions): Promise<VoucherDto>;
  prepareChange(change: ChangeInput, options?: RequestOptions): Promise<PreparedChange>;
  getChange(confirmationId: string, options?: RequestOptions): Promise<PreparedChange>;
  applyChange(change: PreparedChange, options?: RequestOptions): Promise<unknown>;
}

export type WriteToolName =
  | 'create_voucher'
  | 'update_voucher'
  | 'submit_voucher'
  | 'withdraw_voucher'
  | 'activate_voucher'
  | 'pause_voucher'
  | 'approve_voucher'
  | 'reject_voucher'
  | 'import_vouchers'
  | 'activate_voucher_batch'
  | 'pause_voucher_batch'
  | 'resume_voucher_batch'
  | 'archive_voucher_batch'
  | 'create_campaign'
  | 'activate_campaign'
  | 'pause_campaign'
  | 'resume_campaign'
  | 'activate_campaign_vouchers'
  | 'pause_campaign_vouchers'
  | 'resume_campaign_vouchers'
  | 'archive_campaign_vouchers'
  | 'update_member_details'
  | 'rename_api_key'
  | 'revoke_api_key'
  | 'set_refund_policy'
  | 'set_voucher_approval_required'
  | 'update_organization_display'
  | 'enable_webhook_endpoint'
  | 'disable_webhook_endpoint'
  | 'replay_webhook_delivery'
  | 'replay_webhook_deliveries'
  | 'set_webhook_endpoint_events'
  | 'send_test_webhook'
  | 'sandbox_earn'
  | 'sandbox_redeem'
  | 'reset_sandbox'
  | 'confirm_change';

export const WRITE_TOOLS: WriteToolName[] = [
  'create_voucher',
  'update_voucher',
  'submit_voucher',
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
  'replay_webhook_delivery',
  'replay_webhook_deliveries',
  'set_webhook_endpoint_events',
  'send_test_webhook',
  'sandbox_earn',
  'sandbox_redeem',
  'reset_sandbox',
  'confirm_change',
];

const WRITE_METHODS: Array<keyof ConsoleWrites> = [
  'organizationPath',
  'consoleVoucher',
  'prepareChange',
  'getChange',
  'applyChange',
];

/** Whether a client can serve the write tools: a signed-in user's, not an API key's. */
export function canServeWrites(client: object): client is ConsoleWrites {
  return WRITE_METHODS.every((method) => typeof (client as Record<string, unknown>)[method] === 'function');
}

/**
 * Preparing changes nothing: Core only stores the change for the user to confirm, so these are
 * read-only to the host. Applying is the write, and it says so, so a host asks the user first.
 */
const PREPARE = { readOnlyHint: true, openWorldHint: true } as const;
const APPLY = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true } as const;

const VOUCHER_ID = z.string().uuid().describe('From list_vouchers or create_voucher');
const DATE = z
  .string()
  .datetime({ offset: true })
  .describe('ISO 8601 with a time zone, e.g. 2026-12-31T23:59:59+07:00');

/**
 * What a voucher gives, beyond `discountType`: the same `octap.benefit.v1` terms the console's voucher form
 * writes (the kind, a minimum order, a cap, the item…), so a voucher made here reads and works like one made
 * there, and a store applies its minimum order and cap. The terms go on-chain when the voucher is activated
 * and never change afterwards; `offerFields` builds them from these fields only, never from free-form JSON.
 */
export const BENEFIT_KINDS = [
  'PERCENT_OFF',
  'AMOUNT_OFF',
  'FREE_ITEM',
  'BUY_X_GET_Y',
  'FREE_SHIPPING',
  'FIXED_PRICE',
  'CUSTOM',
] as const;
export type BenefitKind = (typeof BENEFIT_KINDS)[number];
/** Marks terms written in this shape (the console's `BENEFIT_SCHEMA`). */
export const BENEFIT_SCHEMA = 'octap.benefit.v1';
/** The kinds Core stores as `discountType`; the others live in the terms only. */
const DISCOUNT_OF: Partial<Record<BenefitKind, 'PERCENTAGE' | 'FIXED_AMOUNT' | 'FREE_ITEM'>> = {
  PERCENT_OFF: 'PERCENTAGE',
  AMOUNT_OFF: 'FIXED_AMOUNT',
  FREE_ITEM: 'FREE_ITEM',
};
const KIND_OF_DISCOUNT: Record<string, BenefitKind> = {
  PERCENTAGE: 'PERCENT_OFF',
  FIXED_AMOUNT: 'AMOUNT_OFF',
  FREE_ITEM: 'FREE_ITEM',
};
/** The terms fields each kind uses besides `minOrderVnd` and `appliesTo`, which every kind may have. */
const KIND_FIELDS: Record<BenefitKind, readonly string[]> = {
  PERCENT_OFF: ['maxDiscountVnd'],
  AMOUNT_OFF: [],
  FREE_ITEM: ['item'],
  BUY_X_GET_Y: ['item', 'buyQuantity', 'getQuantity'],
  FREE_SHIPPING: ['maxDiscountVnd'],
  FIXED_PRICE: ['item', 'priceVnd'],
  CUSTOM: ['benefit'],
};
const VND = z.number().int().min(1).max(1_000_000_000_000);

const OFFER_FIELDS = {
  kind: z
    .enum(BENEFIT_KINDS)
    .optional()
    .describe(
      'What it gives, as in the console: PERCENT_OFF, AMOUNT_OFF or FREE_ITEM (the same as discountType), or ' +
        'BUY_X_GET_Y, FREE_SHIPPING, FIXED_PRICE or CUSTOM (leave discountType out for these). Defaults from ' +
        'discountType. Keep the kind the user asked for; CUSTOM is for a reward none of the others describe',
    ),
  minOrderVnd: VND.optional().describe('The smallest order, in VND, it can be used on'),
  maxDiscountVnd: VND.optional().describe('The most it takes off, in VND: PERCENT_OFF and FREE_SHIPPING only'),
  appliesTo: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe('What it applies to, e.g. "Drinks only". The store applies it at checkout'),
  item: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe('FREE_ITEM: the free item; BUY_X_GET_Y: the item bought and given; FIXED_PRICE: what the price is for'),
  buyQuantity: z.number().int().min(1).max(1000).optional().describe('BUY_X_GET_Y: how many to buy (default 1)'),
  getQuantity: z.number().int().min(1).max(1000).optional().describe('BUY_X_GET_Y: how many given free (default 1)'),
  priceVnd: VND.optional().describe('FIXED_PRICE: the special price, in VND'),
  benefit: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .optional()
    .describe('CUSTOM: what the member gets, in your words, e.g. "A private tasting for two"'),
};
const OFFER_KEYS = Object.keys(OFFER_FIELDS) as Array<keyof typeof OFFER_FIELDS>;

/** The fields a merchant sets on a voucher. The terms are built from the offer fields (`offerFields`). */
const VOUCHER_FIELDS = {
  title: z.string().trim().min(1).max(200).describe('What customers see, e.g. "10% off any drink"'),
  description: z.string().trim().max(2000).optional(),
  pointsCost: z.number().int().min(0).describe('Points a member spends to claim it; 0 for a free reward'),
  discountType: z
    .enum(['PERCENTAGE', 'FIXED_AMOUNT', 'FREE_ITEM'])
    .optional()
    .describe('Required unless kind is BUY_X_GET_Y, FREE_SHIPPING, FIXED_PRICE or CUSTOM'),
  discountValue: z
    .string()
    .trim()
    .regex(/^\d{1,12}(\.\d{1,2})?$/)
    .optional()
    .describe(
      'A positive number: "10" for 10% off, "50000" for 50,000 VND off. Leave it out for FREE_ITEM; say what the item is in the title',
    ),
  totalSupply: z
    .number()
    .int()
    .min(1)
    .nullable()
    .optional()
    .describe(
      'How many times this one voucher can be claimed in all ("quantity 100"); null is no limit. Not a ' +
        'number of vouchers: "5 vouchers" is a batch (import_vouchers)',
    ),
  perMemberLimit: z
    .number()
    .int()
    .min(1)
    .nullable()
    .optional()
    .describe('How many one member may hold; null is no limit'),
  startsAt: DATE.nullable()
    .optional()
    .describe(
      'When claims open. Leave it out (null on a change) to open as soon as it is activated, also for "now" or ' +
        '"today": a time already past, such as today at 00:00, is refused',
    ),
  expiresAt: DATE.nullable().optional().describe('When claims close; at least a day after it is activated'),
  validForDays: z
    .number()
    .int()
    .min(1)
    .max(3650)
    .nullable()
    .optional()
    .describe("Days each customer's voucher stays usable after they get it; null: until expiresAt"),
  ...OFFER_FIELDS,
};

const CAMPAIGN_ID = z.string().uuid().describe('From list_campaigns');

const ITEM_FIELDS = {
  code: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_-]{1,64}$/)
    .describe('A unique code in this organization, e.g. COFFEE10'),
  ...VOUCHER_FIELDS,
};

/** One voucher of an import: a batch's vouchers join one campaign, named on the batch. */
const ITEM_INPUT = z.object(ITEM_FIELDS).strict();

const CREATE_INPUT = z
  .object({
    ...ITEM_FIELDS,
    campaignId: CAMPAIGN_ID.optional().describe(
      'Put it in this campaign (list_campaigns), one that is not over. Later it can be moved or taken out in the console',
    ),
  })
  .strict();

const UPDATE_INPUT = z
  .object({
    voucherId: VOUCHER_ID,
    changes: z
      .object(Object.fromEntries(Object.entries(VOUCHER_FIELDS).map(([key, schema]) => [key, schema.optional()])))
      .strict()
      .refine((value) => Object.keys(value).length > 0, 'Change at least one field'),
  })
  .strict();

const VOUCHER_ONLY = z.object({ voucherId: VOUCHER_ID }).strict();

const PREPARED = z.object({
  confirmationId: z.string(),
  summary: z.string().describe('Show this to the user, word for word, and ask whether to go ahead'),
  expiresAt: z.string().describe('The confirmation expires then (5 minutes); prepare it again after'),
  nextStep: z.string(),
  title: z.string().optional().describe('The action, for a card that shows the change'),
  details: z
    .array(z.object({ label: z.string(), value: z.string() }))
    .nullable()
    .optional()
    .describe('The fields of the change as labelled rows, for a card that shows it'),
});

const APPLIED = z.object({
  done: z.literal(true),
  summary: z.string().describe('What was changed'),
  voucher: VOUCHER_DETAIL.nullable().describe('The voucher as it is now, when the change was to one voucher'),
  campaign: CAMPAIGN.nullable().describe('The campaign as it is now, when the change was to a campaign'),
  outcomes: z
    .array(z.object({ code: nullableString, result: z.string(), reason: nullableString }))
    .nullable()
    .describe("Each voucher's result when the change was to a batch: created, conflict, error, activated, failed…"),
  batch: z
    .object({ batchId: z.string(), name: nullableString })
    .nullable()
    .describe('The batch, when the change imported one or acted on one'),
  sandbox: z
    .object({
      transactionId: nullableString,
      status: nullableString,
      pointsEarned: nullableNumber,
      pointsRedeemed: nullableNumber,
      newBalance: nullableNumber.describe("The member's sandbox balance after it"),
      balancesCleared: nullableNumber,
      transactionsCleared: nullableNumber,
    })
    .nullable()
    .describe('The result when the change was to the sandbox: test points only, nothing real moved'),
  nextStep: z.string().describe('What to do before telling the user it is done'),
});

/**
 * Who makes a prepared change: the model, with `confirm_change`, once the user agreed (an MCP client),
 * or only the user, by pressing Confirm on the card the host shows (the dashboard assistant, OCT-422).
 */
export type ConfirmedBy = 'tool' | 'user';

const NEXT_STEP: Record<ConfirmedBy, string> = {
  tool:
    'Nothing has changed yet. Show the summary to the user and ask them to confirm. Only if they clearly ' +
    'agree, call confirm_change with this confirmationId. If they decline or want changes, do not call it.',
  user:
    'Nothing has changed yet. The user sees this change as a card with Confirm and Cancel: tell them in one ' +
    'sentence what it does and ask them to press Confirm. You cannot make the change yourself, even if they ' +
    'agree in words; if they want something different, prepare the change again.',
};

const UNTIL: Record<ConfirmedBy, string> = {
  tool: 'Nothing changes until confirm_change.',
  user: 'Nothing changes until the user presses Confirm on the card.',
};

/**
 * The write tools (OCT-314). Every change takes two calls: the tool named for it prepares the change
 * and returns a summary and a confirmation id, changing nothing; `confirm_change` makes it, once the
 * user agreed. Core checks the persona, the organization and the confirmation again on the write, so
 * these tools hold no authority: a wrong persona map can show a tool Core then refuses.
 */
export function registerWriteTools(
  server: McpServer,
  core: ConsoleWrites & Partial<ConsoleReads>,
  allowed: ReadonlySet<string>,
  confirmedBy: ConfirmedBy = 'tool',
) {
  const prepare = <Args>(
    name: WriteToolName,
    description: string,
    input: z.ZodType<Args>,
    build: (args: Args, signal: AbortSignal) => Promise<ChangeInput>,
    /** The reads the tool describes the change with; it is offered only when the client has them. */
    needs: Array<keyof ConsoleReads> = [],
  ) => {
    if (!allowed.has(name) || !needs.every((read) => typeof core[read] === 'function')) return;
    server.registerTool(
      name,
      {
        description: `${description} This only prepares the change: it returns a summary to show the user and a confirmationId. ${UNTIL[confirmedBy]}`,
        inputSchema: input,
        outputSchema: PREPARED,
        annotations: PREPARE,
      },
      async (args: Args, extra: ToolExtra) => {
        try {
          const signal = combineSignal(extra);
          const { current, ...input } = await build(args, signal);
          const change = await core.prepareChange(input, { signal });
          return result(
            name,
            {
              confirmationId: change.confirmationId,
              summary: change.summary,
              expiresAt: change.expiresAt,
              nextStep: NEXT_STEP[confirmedBy],
              ...changeView({ ...input, current }),
            },
            true,
          );
        } catch (error) {
          return writeError(name, error);
        }
      },
    );
  };

  const voucherLabel = (voucher: VoucherDto) => `"${voucher.title}" (${voucher.code}, now ${voucher.status})`;
  const voucherChange = async (
    voucherId: string,
    signal: AbortSignal,
    describe: (voucher: VoucherDto) => Omit<ChangeInput, 'path'> & { suffix?: string },
  ): Promise<ChangeInput> => {
    const voucher = await core.consoleVoucher(voucherId, { signal });
    const { suffix, ...change } = describe(voucher);
    return {
      ...change,
      path: core.organizationPath(`/vouchers/${encodeURIComponent(voucherId)}${suffix ?? ''}`),
      current: voucher as unknown as Record<string, unknown>,
    };
  };

  // --- Campaigns (OCT-340) ----------------------------------------------------------------------

  const campaignLabel = (campaign: Pick<CampaignView, 'name' | 'status'>) =>
    `"${campaign.name}" (now ${campaign.status})`;
  /**
   * The campaign a new voucher joins, refused here when it is over (Core refuses it too, 409): the
   * summary names it, so the user sees which promotion the voucher goes into.
   */
  const joinable = async (campaignId: string | undefined, signal: AbortSignal): Promise<string> => {
    if (!campaignId) return '';
    if (typeof core.consoleCampaign !== 'function') return ` It joins campaign ${campaignId}.`;
    const campaign = await core.consoleCampaign(campaignId, { signal });
    if (campaignOver(campaign))
      throw new WriteInputError(`Campaign ${campaignLabel(campaign)} is over and takes no new vouchers.`);
    return ` It joins campaign ${campaignLabel(campaign)}, which runs until ${campaign.endsAt}.`;
  };

  prepare(
    'create_voucher',
    'Create a new voucher as a DRAFT: customers cannot see or claim it until it is activated (or, for a ' +
      'Business Developer, submitted and approved by an Owner). It can join a campaign that is not over. Any ' +
      'kind the console offers: a discount (discountType), a free item, buy X get Y, free delivery, a special ' +
      'price or a custom reward (kind), with a minimum order, a cap and what it applies to. Use the kind the ' +
      'user asked for: if it needs a field they did not give (a special price, an item), ask them for it; never ' +
      'switch to another kind, such as CUSTOM, to do without it, since the terms go on-chain for good. One ' +
      'voucher only: when the user asks for a number of vouchers ("5 vouchers", "30 codes"), use ' +
      'import_vouchers instead, even with one code given (it is the prefix: X-001, X-002, …). A quantity of ' +
      'one voucher ("quantity 100") is totalSupply.',
    CREATE_INPUT,
    async (args, signal) => {
      refusePast(args, OPEN_ON_ACTIVATION);
      return {
        method: 'POST',
        path: core.organizationPath('/vouchers'),
        body: definedOnly({ ...offerFields(args), status: 'DRAFT' }),
        summary: `Create a draft voucher ${describeFields(args)}.${await joinable(args.campaignId, signal)}`,
      };
    },
  );

  prepare(
    'update_voucher',
    "Change a voucher's fields. A Business Developer can change drafts only. Once a voucher is live, its " +
      'terms and dates are fixed on-chain; only supply and per-member limit may still change. The offer fields ' +
      '(kind, minimum order, cap, item…) change the terms of a draft; a discount voucher cannot become a ' +
      'kind without a discountType: create a new one.',
    UPDATE_INPUT,
    async (args, signal) =>
      voucherChange(args.voucherId, signal, (voucher) => {
        refusePublishedDates(args.changes, voucher);
        refusePast(args.changes, 'to open it as soon as it is live, set startsAt to null', voucher);
        return {
          method: 'PATCH',
          body: definedOnly(offerFields(args.changes, voucher)),
          summary: `Change voucher ${voucherLabel(voucher)}: ${describeFields(args.changes)}.`,
        };
      }),
  );

  prepare(
    'submit_voucher',
    'Send a draft voucher to an Owner for approval (Business Developer).',
    VOUCHER_ONLY,
    async (args, signal) =>
      voucherChange(args.voucherId, signal, (voucher) => ({
        method: 'POST',
        suffix: '/submit',
        body: {},
        summary: `Submit voucher ${voucherLabel(voucher)} to an Owner for approval.`,
      })),
  );

  prepare(
    'withdraw_voucher',
    'Take a voucher waiting for approval back to DRAFT.',
    VOUCHER_ONLY,
    async (args, signal) =>
      voucherChange(args.voucherId, signal, (voucher) => ({
        method: 'POST',
        suffix: '/withdraw',
        body: {},
        summary: `Withdraw voucher ${voucherLabel(voucher)} back to draft.`,
      })),
  );

  prepare(
    'activate_voucher',
    'Make a voucher live: publish a draft (its terms go on-chain and cannot change afterwards), or resume a ' +
      'paused one. An Owner may; a Business Developer uses submit_voucher instead where approval is required.',
    VOUCHER_ONLY,
    async (args, signal) => {
      const voucher = await core.consoleVoucher(args.voucherId, { signal });
      // A campaign's voucher can't go live once the campaign is over. Core refuses it too (409, #111);
      // checking first keeps the user from confirming a change that can't happen.
      if (voucher.campaignId && typeof core.consoleCampaign === 'function') {
        const campaign = await core.consoleCampaign(voucher.campaignId, { signal });
        if (campaignOver(campaign))
          throw new WriteInputError(
            `Voucher ${voucherLabel(voucher)} belongs to campaign ${campaignLabel(campaign)}, which is over, so ` +
              'it should not go live.',
          );
      }
      // A Business Developer (no approve_voucher) can't publish a draft while approval is on: Core refuses it
      // on confirm (403). Saying so now, with the tool that does work, spares the user a confirmation that fails.
      if (
        voucher.status === 'DRAFT' &&
        !allowed.has('approve_voucher') &&
        allowed.has('submit_voucher') &&
        typeof core.getOrganization === 'function' &&
        (await core.getOrganization({ signal })).voucherApprovalRequired
      )
        throw new WriteInputError(
          `This organization requires an Owner's approval to publish a voucher. Prepare submit_voucher for ` +
            `${voucherLabel(voucher)} instead: an Owner then approves it, and it goes live.`,
        );
      return {
        method: 'PATCH',
        path: core.organizationPath(`/vouchers/${encodeURIComponent(args.voucherId)}`),
        // The voucher as the user saw it: Core refuses it (409) if it changed since, so no edit goes live
        // unseen. Required when an Owner activates while approval is on; ignored otherwise (OCT-324).
        body: { status: 'ACTIVE', expectedUpdatedAt: voucher.updatedAt },
        summary:
          voucher.status === 'PAUSED'
            ? `Resume voucher ${voucherLabel(voucher)}: members can claim it again.`
            : `Activate voucher ${voucherLabel(voucher)}: its terms are published on-chain and can't change ` +
              'afterwards, and members can claim it.',
      };
    },
  );

  prepare(
    'pause_voucher',
    'Pause a live voucher: members cannot claim it until it is resumed. Vouchers already claimed stay usable (Owner).',
    VOUCHER_ONLY,
    async (args, signal) =>
      voucherChange(args.voucherId, signal, (voucher) => ({
        method: 'PATCH',
        body: { status: 'PAUSED' },
        summary: `Pause voucher ${voucherLabel(voucher)}: members can't claim it until it is resumed.`,
      })),
  );

  prepare(
    'approve_voucher',
    'Approve a voucher waiting for approval: it is published and goes live (Owner).',
    VOUCHER_ONLY,
    async (args, signal) =>
      voucherChange(args.voucherId, signal, (voucher) => ({
        method: 'POST',
        suffix: '/approve',
        body: { approvalRequestId: pendingApproval(voucher) },
        summary: `Approve voucher ${voucherLabel(voucher)}: its terms are published on-chain and members can claim it.`,
      })),
  );

  prepare(
    'reject_voucher',
    'Reject a voucher waiting for approval, with a reason shown to whoever submitted it (Owner).',
    z
      .object({
        voucherId: VOUCHER_ID,
        reason: z.string().trim().min(1).max(500).describe('Why, shown to whoever submitted it'),
      })
      .strict(),
    async (args, signal) =>
      voucherChange(args.voucherId, signal, (voucher) => ({
        method: 'POST',
        suffix: '/reject',
        body: { approvalRequestId: pendingApproval(voucher), reason: args.reason },
        summary: `Reject voucher ${voucherLabel(voucher)} with the reason: "${args.reason}". It goes back to draft.`,
      })),
  );

  // --- Batches (OCT-303) ------------------------------------------------------------------------

  const batchOf = (batchId: string, signal: AbortSignal) => core.consoleVoucherBatch!(batchId, { signal });
  const batchLabel = (batch: { name?: string | null; id: string }) =>
    batch.name ? `"${batch.name}"` : `${batch.id.slice(0, 8)}…`;
  const batchPath = (batchId: string, action: string) =>
    core.organizationPath(`/voucher-batches/${encodeURIComponent(batchId)}/${action}`);
  const BATCH_ONLY = z.object({ batchId: z.string().uuid().describe('From list_voucher_batches') }).strict();

  prepare(
    'import_vouchers',
    'Import up to 100 vouchers as one draft batch, e.g. from a list the user pasted, or whenever the user ' +
      'asks for a number of vouchers ("5 vouchers … code X"): give each its own code, X-001, X-002, … from ' +
      'the one they gave, and say so. Every voucher is a draft until the batch is activated. A code that already exists is reported, not overwritten (only a ' +
      'draft of an archived batch is replaced).',
    z
      .object({
        name: z.string().trim().max(120).optional().describe('A label, e.g. the file name or "Tet 2027"'),
        items: z.array(ITEM_INPUT).min(1).max(100),
        campaignId: CAMPAIGN_ID.optional().describe(
          'Put every voucher this batch creates in this campaign (list_campaigns), one that is not over',
        ),
      })
      .strict(),
    async (args, signal) => {
      // A list sent again may hold vouchers that have opened since: Core reports those as unchanged.
      const now = Date.now();
      const anyPast = args.items.some((item) =>
        [item.startsAt, item.expiresAt].some((value) => value != null && Date.parse(value) < now),
      );
      const stored = new Map(
        anyPast ? (await core.consoleVouchers?.({ signal }))?.map((voucher) => [voucher.code, voucher]) : [],
      );
      return {
        method: 'POST',
        path: core.organizationPath('/voucher-batches'),
        body: definedOnly({
          name: args.name,
          items: args.items.map((item) => {
            try {
              refusePast(item, OPEN_ON_ACTIVATION, stored.get(item.code));
              return definedOnly(offerFields(item));
            } catch (error) {
              if (error instanceof WriteInputError) throw new WriteInputError(`${item.code}: ${error.message}`);
              throw error;
            }
          }),
          campaignId: args.campaignId,
        }),
        summary:
          `Import ${count(args.items.length, 'voucher')} as one draft batch${args.name ? ` "${args.name}"` : ''}: ` +
          shortList(
            args.items.map((item) => `${item.code} "${item.title}" (${item.pointsCost} points)`),
            500,
            '; ',
          ) +
          '.' +
          batchOffer(args.items) +
          ' A code that already exists is reported and left as it is.' +
          (await joinable(args.campaignId, signal)).replace(' It joins', ' The new vouchers join'),
      };
    },
  );

  prepare(
    'activate_voucher_batch',
    "Activate a batch's draft and waiting vouchers. For an Owner they are published on-chain (terms can't " +
      'change afterwards) and go live; for a Business Developer, they go to an Owner for approval when ' +
      'approval is on.',
    BATCH_ONLY,
    async (args, signal) => {
      const batch = await batchOf(args.batchId, signal);
      const pending = batch.vouchers.filter(
        (voucher) => voucher.status === 'DRAFT' || voucher.status === 'PENDING_APPROVAL',
      );
      if (pending.length === 0)
        throw new WriteInputError(`Batch ${batchLabel(batch)} has no draft or waiting voucher to activate.`);
      return {
        method: 'POST',
        path: batchPath(args.batchId, 'activate'),
        // The vouchers as the user saw them: one changed since fails alone instead of going live unseen.
        body: { seen: pending.map((voucher) => ({ voucherId: voucher.id, updatedAt: voucher.updatedAt })) },
        summary:
          `Activate batch ${batchLabel(batch)}: ${count(pending.length, 'voucher')} (` +
          shortList(pending.map((voucher) => voucher.code)) +
          "). For an Owner, their terms are published on-chain and can't change afterwards, and members can claim them.",
      };
    },
    ['consoleVoucherBatch'],
  );

  const BATCH_ACTIONS = [
    [
      'pause_voucher_batch',
      'pause',
      'Pause every live voucher of a batch (Owner).',
      "members can't claim them until resumed",
    ],
    [
      'resume_voucher_batch',
      'resume',
      'Resume the paused vouchers of a batch (Owner).',
      'members can claim them again',
    ],
    [
      'archive_voucher_batch',
      'archive',
      'Archive a batch: it leaves the batch list. Live vouchers stay live.',
      'it leaves the batch list; live vouchers stay live',
    ],
  ] as const;
  for (const [name, action, description, effect] of BATCH_ACTIONS) {
    prepare(
      name,
      description,
      BATCH_ONLY,
      async (args, signal) => {
        const batch = await batchOf(args.batchId, signal);
        return {
          method: 'POST',
          path: batchPath(args.batchId, action),
          body: {},
          summary: `${action[0].toUpperCase()}${action.slice(1)} batch ${batchLabel(batch)}: ${effect}.`,
        };
      },
      ['consoleVoucherBatch'],
    );
  }

  const campaignById = (campaignId: string, signal: AbortSignal) => core.consoleCampaign!(campaignId, { signal });
  const campaignPath = (campaignId: string, action: string) =>
    core.organizationPath(`/campaigns/${encodeURIComponent(campaignId)}/${action}`);
  const CAMPAIGN_ONLY = z.object({ campaignId: CAMPAIGN_ID }).strict();
  const boost = (multiplierBps: number | null) =>
    multiplierBps === null ? 'no earn boost (it only groups vouchers)' : `${multiplierBps / 10_000}x points on earns`;

  prepare(
    'create_campaign',
    'Create a campaign as a DRAFT: a named, time-boxed promotion that boosts the earns naming it, groups ' +
      'vouchers, or both. Nothing is boosted until an Owner activates it. A campaign without a boost only ' +
      'groups vouchers: an earn that names it is refused (422).',
    z
      .object({
        name: z.string().trim().min(1).max(160).describe('e.g. "Tet 2027 double points"'),
        description: z.string().trim().max(2000).optional(),
        startsAt: DATE.optional().describe(
          'When it starts. Leave it out to start now or today: it then starts when the user confirms. A time ' +
            'already past, such as today at 00:00, is refused',
        ),
        endsAt: DATE.describe('After startsAt, and in the future. The campaign ends by itself then'),
        multiplier: z
          .number()
          .gt(1)
          .max(10)
          .optional()
          .describe('The earn boost, e.g. 2 for double points (at most 10). Leave it out to only group vouchers'),
      })
      .strict()
      .refine(
        (value) => value.startsAt === undefined || Date.parse(value.endsAt) > Date.parse(value.startsAt),
        'endsAt must be after startsAt',
      ),
    async (args) => {
      refusePast(args, 'to start now or today, leave startsAt out');
      const multiplierBps = args.multiplier === undefined ? null : Math.round(args.multiplier * 10_000);
      return {
        method: 'POST',
        path: core.organizationPath('/campaigns'),
        body: definedOnly({
          name: args.name,
          description: args.description,
          startsAt: args.startsAt,
          endsAt: args.endsAt,
          multiplierBps: multiplierBps ?? undefined,
        }),
        summary:
          `Create a draft campaign "${args.name}" ` +
          `${args.startsAt ? `from ${args.startsAt}` : 'from when this is confirmed'} to ${args.endsAt}, with ${boost(multiplierBps)}. ` +
          'Nothing changes for members until an Owner activates it.',
      };
    },
  );

  const CAMPAIGN_ACTIONS = [
    [
      'activate_campaign',
      'activate',
      'Activate (approve) a draft campaign (Owner). Earns that name it get its boost from startsAt to endsAt; ' +
        'one that names it before startsAt is refused (422), so activating early boosts nothing yet. A paused ' +
        'one is resumed with resume_campaign.',
      (campaign: CampaignView) =>
        `earns that name it get ${boost(campaign.multiplierBps)} from ${campaign.startsAt} until ${campaign.endsAt}`,
    ],
    [
      'pause_campaign',
      'pause',
      'Pause an active campaign (Owner): earns that name it are refused until it is resumed. Its vouchers stay as they are.',
      () => 'earns that name it are refused until it is resumed; its vouchers stay as they are',
    ],
    [
      'resume_campaign',
      'resume',
      'Resume a paused campaign (Owner).',
      (campaign: CampaignView) => `earns that name it get ${boost(campaign.multiplierBps)} again`,
    ],
  ] as const;
  for (const [name, action, description, effect] of CAMPAIGN_ACTIONS) {
    prepare(
      name,
      description,
      CAMPAIGN_ONLY,
      async (args, signal) => {
        const campaign = await campaignById(args.campaignId, signal);
        // Core's rules (CampaignsRepository TRANSITIONS), checked first so the user is never asked to
        // confirm a change Core would refuse.
        const problem = transitionProblem(action, campaign);
        if (problem) throw new WriteInputError(`Campaign ${campaignLabel(campaign)} ${problem}.`);
        return {
          method: 'POST',
          path: campaignPath(args.campaignId, action),
          body: {},
          summary: `${action[0].toUpperCase()}${action.slice(1)} campaign ${campaignLabel(campaign)}: ${effect(campaign)}.`,
        };
      },
      ['consoleCampaign'],
    );
  }

  prepare(
    'activate_campaign_vouchers',
    "Activate a campaign's draft and waiting vouchers, like a batch: for an Owner they are published on-chain " +
      "(terms can't change afterwards) and go live; for a Business Developer, they go to an Owner for approval " +
      'when approval is on. Refused once the campaign is over.',
    CAMPAIGN_ONLY,
    async (args, signal) => {
      const campaign = await campaignById(args.campaignId, signal);
      if (campaignOver(campaign))
        throw new WriteInputError(`Campaign ${campaignLabel(campaign)} is over: its vouchers can't be activated.`);
      const pending = (campaign.vouchers ?? []).filter(
        (voucher) => voucher.status === 'DRAFT' || voucher.status === 'PENDING_APPROVAL',
      );
      if (pending.length === 0)
        throw new WriteInputError(`Campaign ${campaignLabel(campaign)} has no draft or waiting voucher to activate.`);
      return {
        method: 'POST',
        path: campaignPath(args.campaignId, 'vouchers/activate'),
        // The vouchers as the user saw them, as for a batch (OCT-324).
        body: { seen: pending.map((voucher) => ({ voucherId: voucher.id, updatedAt: voucher.updatedAt })) },
        summary:
          `Activate the vouchers of campaign ${campaignLabel(campaign)}: ${count(pending.length, 'voucher')} (` +
          shortList(pending.map((voucher) => voucher.code)) +
          "). For an Owner, their terms are published on-chain and can't change afterwards, and members can claim them.",
      };
    },
    ['consoleCampaign'],
  );

  const CAMPAIGN_VOUCHER_ACTIONS = [
    [
      'pause_campaign_vouchers',
      'pause',
      "Pause every live voucher of a campaign (Owner). The campaign's earn boost is unchanged.",
      "members can't claim them until resumed",
    ],
    [
      'resume_campaign_vouchers',
      'resume',
      'Resume the paused vouchers of a campaign (Owner).',
      'members can claim them again',
    ],
    [
      'archive_campaign_vouchers',
      'archive',
      "Archive every voucher of a campaign: members can't claim them any more. The campaign itself is unchanged.",
      "members can't claim them any more; the campaign itself is unchanged",
    ],
  ] as const;
  for (const [name, action, description, effect] of CAMPAIGN_VOUCHER_ACTIONS) {
    prepare(
      name,
      description,
      CAMPAIGN_ONLY,
      async (args, signal) => {
        const campaign = await campaignById(args.campaignId, signal);
        const vouchers = campaign.vouchers ?? [];
        if (vouchers.length === 0) throw new WriteInputError(`Campaign ${campaignLabel(campaign)} has no vouchers.`);
        return {
          method: 'POST',
          path: campaignPath(args.campaignId, `vouchers/${action}`),
          body: {},
          summary:
            `${action[0].toUpperCase()}${action.slice(1)} the vouchers of campaign ${campaignLabel(campaign)} ` +
            `(${count(vouchers.length, 'voucher')}): ${effect}.`,
        };
      },
      ['consoleCampaign'],
    );
  }

  // --- Members ----------------------------------------------------------------------------------

  const MEMBER = z.string().uuid().describe('From find_member');
  const memberChange = async (
    memberId: string,
    signal: AbortSignal,
    describe: (label: string, status: string | null | undefined) => Pick<ChangeInput, 'body' | 'summary'>,
  ): Promise<ChangeInput> => {
    const member = await core.getMember!(memberId, { signal });
    const label = member.displayName ? `${member.displayName} (${memberId.slice(0, 8)}…)` : memberId;
    return {
      method: 'PATCH',
      path: core.organizationPath(`/members/${encodeURIComponent(memberId)}`),
      ...describe(label, member.status),
    };
  };

  prepare(
    'update_member_details',
    "Replace a member's metadata (Owner). Their name, email and phone are their own and cannot be changed here.",
    z
      .object({
        memberId: MEMBER,
        metadata: z.record(z.string(), z.unknown()).describe('Replaces the whole metadata object'),
      })
      .strict(),
    async (args, signal) =>
      memberChange(args.memberId, signal, (label) => ({
        body: { metadata: args.metadata },
        summary: `Change member ${label}: metadata: ${JSON.stringify(args.metadata)}.`,
      })),
    ['getMember'],
  );

  // Blocking or unblocking a member, and ending or archiving a campaign, need a code from the user's
  // sign-in email (core#229): only in the OctaP console, never through an AI app, so no tool here.

  // --- API keys: rename and revoke only. Creating one would put its secret in the conversation. ---

  const KEY_PREFIX = z.string().trim().min(4).max(64).describe('The keyPrefix from list_api_keys');
  const keyChange = async (
    keyPrefix: string,
    signal: AbortSignal,
    describe: (key: { name: string; scopes: string[] }) => Pick<ChangeInput, 'method' | 'body' | 'summary'>,
  ): Promise<ChangeInput> => {
    const key = (await core.listApiKeys!({ signal })).find((candidate) => candidate.keyPrefix === keyPrefix);
    if (!key?.id)
      throw new WriteInputError(`No API key with the prefix ${keyPrefix}. Use list_api_keys to look it up.`);
    return { ...describe(key), path: core.organizationPath(`/api-credentials/${encodeURIComponent(key.id)}`) };
  };

  prepare(
    'rename_api_key',
    'Rename an API key. A Business Developer may rename read-only keys only.',
    z.object({ keyPrefix: KEY_PREFIX, name: z.string().trim().min(1).max(100) }).strict(),
    async (args, signal) =>
      keyChange(args.keyPrefix, signal, (key) => ({
        method: 'PATCH',
        body: { name: args.name },
        summary: `Rename API key ${args.keyPrefix}… from "${key.name}" to "${args.name}".`,
      })),
    ['listApiKeys'],
  );

  prepare(
    'revoke_api_key',
    'Revoke an API key: every system using it stops working at once, and it cannot be undone. A Business ' +
      'Developer may revoke read-only keys only.',
    z.object({ keyPrefix: KEY_PREFIX }).strict(),
    async (args, signal) =>
      keyChange(args.keyPrefix, signal, (key) => ({
        method: 'DELETE',
        body: {},
        summary:
          `Revoke API key "${key.name}" (${args.keyPrefix}…, ${key.scopes.join(' and ')}): every system using it ` +
          'stops working at once. This cannot be undone.',
      })),
    ['listApiKeys'],
  );

  // --- Organization settings (Owner) ------------------------------------------------------------

  prepare(
    'set_refund_policy',
    'Publish a new version of the voucher refund policy (Owner). Fields left out keep their current value.',
    z
      .object({
        allowUnused: z.boolean().optional(),
        allowExpired: z.boolean().optional(),
        allowRedeemed: z.boolean().optional(),
        restockUnused: z.boolean().optional(),
        refundWindowDays: z.number().int().min(1).max(3650).nullable().optional().describe('null: no time limit'),
        reason: z.string().trim().min(1).max(500).describe('Why the policy changes, kept with this version'),
      })
      .strict(),
    async (args, signal) => {
      const current = await core.getRefundPolicy!({ signal });
      const next = {
        allowUnused: args.allowUnused ?? current.allowUnused,
        allowExpired: args.allowExpired ?? current.allowExpired,
        allowRedeemed: args.allowRedeemed ?? current.allowRedeemed,
        restockUnused: args.restockUnused ?? current.restockUnused,
        refundWindowDays: args.refundWindowDays === undefined ? current.refundWindowDays : args.refundWindowDays,
      };
      const changes = (Object.keys(REFUND_FIELDS) as Array<keyof typeof REFUND_FIELDS>)
        .filter((field) => next[field] !== current[field])
        .map((field) => `${REFUND_FIELDS[field]}: ${show(current[field])} → ${show(next[field])}`);
      if (changes.length === 0) throw new WriteInputError('That is already the current refund policy.');
      return {
        method: 'PUT',
        path: core.organizationPath('/refund-policy'),
        body: { ...next, reason: args.reason },
        summary: `Publish refund policy version ${current.version + 1}: ${changes.join('; ')}. Reason: "${args.reason}".`,
      };
    },
    ['getRefundPolicy'],
  );

  prepare(
    'set_voucher_approval_required',
    "Turn the Owner's approval of Business Developers' vouchers on or off (Owner).",
    z.object({ required: z.boolean() }).strict(),
    async (args) => ({
      method: 'PATCH',
      path: core.organizationPath('/settings'),
      body: { voucherApprovalRequired: args.required },
      summary: args.required
        ? "Require an Owner's approval before a Business Developer's voucher goes live."
        : "Stop requiring an Owner's approval: Business Developers can activate vouchers themselves. Vouchers " +
          'already waiting stay waiting.',
    }),
  );

  prepare(
    'update_organization_display',
    "Change the organization's display name or logo (Owner). Legal details change only through a request " +
      'to the System Admin, not here.',
    z
      .object({
        name: z.string().trim().min(2).max(160).optional(),
        logoUrl: z
          .string()
          .url()
          .startsWith('https://')
          .max(2048)
          .nullable()
          .optional()
          .describe('An https URL; null removes the logo'),
      })
      .strict()
      .refine((value) => value.name !== undefined || value.logoUrl !== undefined, 'Change at least one field'),
    async (args, signal) => {
      const organization = await core.getOrganization!({ signal });
      return {
        method: 'PATCH',
        path: core.organizationPath('/profile'),
        body: definedOnly({ name: args.name, logoUrl: args.logoUrl }),
        summary:
          'Change the organization: ' +
          [
            args.name !== undefined ? `name: "${organization.name}" → "${args.name}"` : null,
            args.logoUrl !== undefined ? `logo: ${args.logoUrl ?? 'removed'}` : null,
          ]
            .filter(Boolean)
            .join('; ') +
          '.',
      };
    },
    ['getOrganization'],
  );

  // --- Webhooks: never registering one or rotating its secret, which would return the secret. ----

  const ENDPOINT_ACTIONS = [
    [
      'disable_webhook_endpoint',
      'disable',
      'Stop sending events to a webhook endpoint (Owner).',
      'events stop being sent to it',
    ],
    [
      'enable_webhook_endpoint',
      'enable',
      'Send events to a disabled webhook endpoint again (Owner).',
      'events are sent to it again',
    ],
  ] as const;
  for (const [name, action, description, effect] of ENDPOINT_ACTIONS) {
    prepare(
      name,
      description,
      z.object({ endpointId: z.string().uuid().describe('From list_webhook_endpoints') }).strict(),
      async (args, signal) => {
        const endpoint = (await core.consoleWebhookEndpoints!({ signal })).find((item) => item.id === args.endpointId);
        if (!endpoint) throw new WriteInputError('No webhook endpoint with this id. Use list_webhook_endpoints.');
        return {
          method: 'POST',
          path: core.organizationPath(`/webhooks/endpoints/${encodeURIComponent(args.endpointId)}/${action}`),
          body: {},
          summary: `${action === 'enable' ? 'Enable' : 'Disable'} the webhook endpoint ${withoutQuery(endpoint.url)}: ${effect}.`,
        };
      },
      ['consoleWebhookEndpoints'],
    );
  }

  prepare(
    'send_test_webhook',
    'Send a webhook.test event carrying a message to one endpoint, through the normal signed delivery, to ' +
      'check the receiver works. It is tried once, and Core limits how often one endpoint can be tested. ' +
      'Nothing else changes.',
    z
      .object({
        endpointId: z.string().uuid().describe('From list_webhook_endpoints'),
        message: z
          .string()
          .trim()
          .min(1)
          .max(500)
          .describe('What the receiver gets in the event, e.g. "Testing the new till"'),
      })
      .strict(),
    async (args, signal) => {
      const endpoint = (await core.consoleWebhookEndpoints!({ signal })).find((item) => item.id === args.endpointId);
      if (!endpoint) throw new WriteInputError('No webhook endpoint with this id. Use list_webhook_endpoints.');
      return {
        method: 'POST',
        path: core.organizationPath(`/webhooks/endpoints/${encodeURIComponent(args.endpointId)}/test`),
        body: { message: args.message },
        summary:
          `Send a webhook.test event to ${withoutQuery(endpoint.url)} with the message "${args.message}". Check ` +
          'list_webhook_deliveries for the result.',
      };
    },
    ['consoleWebhookEndpoints'],
  );

  prepare(
    'replay_webhook_delivery',
    'Send a failed (DEAD_LETTER) webhook delivery again, with the same event id.',
    z.object({ deliveryId: z.string().uuid().describe('From list_webhook_deliveries') }).strict(),
    async (args, signal) => {
      const delivery = (await core.consoleWebhookDeliveries!({ signal })).find((item) => item.id === args.deliveryId);
      if (!delivery) throw new WriteInputError('No recent webhook delivery with this id. Use list_webhook_deliveries.');
      return {
        method: 'POST',
        path: core.organizationPath(`/webhooks/deliveries/${encodeURIComponent(args.deliveryId)}/replay`),
        body: {},
        summary:
          `Send the ${delivery.eventType ?? 'webhook'} event of delivery ${args.deliveryId.slice(0, 8)}… again ` +
          `(now ${delivery.status ?? 'unknown'}).`,
      };
    },
    ['consoleWebhookDeliveries'],
  );

  prepare(
    'replay_webhook_deliveries',
    'Send again every failed (DEAD_LETTER) delivery of one webhook endpoint since a time, with the same event ' +
      'ids: after the receiver was down. Up to 1000 at a time; the result says if more were left. The endpoint ' +
      'must be enabled.',
    z
      .object({
        endpointId: z.string().uuid().describe('From list_webhook_endpoints'),
        since: z.string().datetime({ offset: true }).describe('ISO 8601: deliveries created at or after it'),
      })
      .strict(),
    async (args, signal) => {
      const endpoint = (await core.consoleWebhookEndpoints!({ signal })).find((item) => item.id === args.endpointId);
      if (!endpoint) throw new WriteInputError('No webhook endpoint with this id. Use list_webhook_endpoints.');
      if (endpoint.status && endpoint.status !== 'ACTIVE')
        throw new WriteInputError('Enable this endpoint first, or its deliveries fail again.');
      return {
        method: 'POST',
        path: core.organizationPath(`/webhooks/endpoints/${encodeURIComponent(args.endpointId)}/replay`),
        body: { since: args.since },
        summary: `Send again every failed delivery to ${withoutQuery(endpoint.url)} since ${args.since}.`,
      };
    },
    ['consoleWebhookEndpoints'],
  );

  prepare(
    'set_webhook_endpoint_events',
    'Choose which event types a webhook endpoint receives (Owner), or every type. Other events stop being ' +
      'sent to it; they can still be read with GET /v1/events.',
    z
      .object({
        endpointId: z.string().uuid().describe('From list_webhook_endpoints'),
        eventTypes: z
          .array(z.string().min(1).max(100))
          .min(1)
          .max(100)
          .nullable()
          .describe('Event types such as "credits.earn.confirmed"; null for every type'),
      })
      .strict(),
    async (args, signal) => {
      const endpoint = (await core.consoleWebhookEndpoints!({ signal })).find((item) => item.id === args.endpointId);
      if (!endpoint) throw new WriteInputError('No webhook endpoint with this id. Use list_webhook_endpoints.');
      return {
        method: 'PATCH',
        path: core.organizationPath(`/webhooks/endpoints/${encodeURIComponent(args.endpointId)}`),
        body: { eventTypes: args.eventTypes },
        summary:
          `Send ${args.eventTypes ? `only ${args.eventTypes.join(', ')}` : 'every event type'} to the webhook ` +
          `endpoint ${withoutQuery(endpoint.url)}.`,
      };
    },
    ['consoleWebhookEndpoints'],
  );

  // --- The sandbox (OCT-433): test points only, recorded under a sandbox key. Never live points. ---

  /** The sandbox write key to use: the one named, or Core picks the newest. Refused early when there is none. */
  const sandboxKey = async (keyPrefix: string | undefined, signal: AbortSignal): Promise<string | undefined> => {
    const keys = (await core.listApiKeys!({ signal })).filter(
      (key) =>
        key.status === 'ACTIVE' &&
        (key.environment === 'SANDBOX' || (!key.environment && key.keyPrefix.startsWith('octap_test_'))) &&
        key.scopes.includes('write'),
    );
    if (!keys.length)
      throw new WriteInputError(
        'There is no active sandbox write key. Ask the user to create one in the console (API keys, environment ' +
          'SANDBOX, scope write); its secret is shown only there, never here.',
      );
    if (keyPrefix === undefined) return undefined;
    const key = keys.find((candidate) => candidate.keyPrefix === keyPrefix);
    if (!key?.id) throw new WriteInputError(`${keyPrefix} is not an active sandbox write key. Use list_api_keys.`);
    return key.id;
  };
  const sandboxMember = async (memberId: string, signal: AbortSignal) => {
    const member = await core.getMember!(memberId, { signal });
    return member.displayName ? `${member.displayName} (${memberId.slice(0, 8)}…)` : memberId;
  };
  const SANDBOX_KEY = z
    .string()
    .trim()
    .min(4)
    .max(64)
    .optional()
    .describe('keyPrefix of the sandbox write key to record it under (list_api_keys); the newest when left out');

  prepare(
    'sandbox_earn',
    'Give a member test points on the sandbox ledger, as a sandbox key earning for a purchase would: the same ' +
      'program rules, confirmed at once. Nothing real moves: no live balance, chain write or webhook. Use it to ' +
      'try an integration or fill a demo.',
    z
      .object({
        memberId: MEMBER,
        purchaseAmount: z
          .number()
          .int()
          .min(1)
          .describe("The purchase in the program currency's minor unit, as for POST /v1/credits/earn"),
        campaignId: CAMPAIGN_ID.optional().describe('An active campaign whose boost applies'),
        keyPrefix: SANDBOX_KEY,
      })
      .strict(),
    async (args, signal) => {
      const credentialId = await sandboxKey(args.keyPrefix, signal);
      const label = await sandboxMember(args.memberId, signal);
      return {
        method: 'POST',
        path: core.organizationPath(`/sandbox/members/${encodeURIComponent(args.memberId)}/earn`),
        body: definedOnly({
          purchaseAmount: args.purchaseAmount,
          campaignId: args.campaignId,
          credentialId,
          idempotencyKey: `mcp-sandbox-${randomUUID()}`,
        }),
        summary: `Sandbox only: earn test points for member ${label} on a purchase of ${args.purchaseAmount}. No real points move.`,
      };
    },
    ['listApiKeys', 'getMember'],
  );

  prepare(
    'sandbox_redeem',
    "Spend a member's test points on the sandbox ledger for a discount, reserved and settled at once (there is " +
      'no customer device to sign in the sandbox). Nothing real moves.',
    z
      .object({
        memberId: MEMBER,
        pointsAmount: z.number().int().min(1),
        discountAmount: z.number().positive().describe("The discount, in the currency's major units, e.g. 25000"),
        currency: z
          .string()
          .regex(/^[A-Z]{3}$/)
          .default('VND')
          .describe('ISO 4217, e.g. VND'),
        orderReference: z.string().trim().min(1).max(100).optional().describe('Your order id; made up when left out'),
        keyPrefix: SANDBOX_KEY,
      })
      .strict(),
    async (args, signal) => {
      const credentialId = await sandboxKey(args.keyPrefix, signal);
      const label = await sandboxMember(args.memberId, signal);
      const currency = args.currency ?? 'VND';
      return {
        method: 'POST',
        path: core.organizationPath(`/sandbox/members/${encodeURIComponent(args.memberId)}/redeem`),
        body: definedOnly({
          pointsAmount: args.pointsAmount,
          discountAmount: args.discountAmount,
          currency,
          orderReference: args.orderReference,
          credentialId,
          idempotencyKey: `mcp-sandbox-${randomUUID()}`,
        }),
        summary:
          `Sandbox only: redeem ${args.pointsAmount} test points of member ${label} for ${args.discountAmount} ` +
          `${currency} off. No real points move.`,
      };
    },
    ['listApiKeys', 'getMember'],
  );

  prepare(
    'reset_sandbox',
    "Start the organization's sandbox over: every member's test points and every sandbox transaction are " +
      'deleted. Live points, members and keys are untouched. It is recorded in the audit log.',
    z.object({}).strict(),
    async () => ({
      method: 'DELETE',
      path: core.organizationPath('/sandbox'),
      body: {},
      summary:
        "Reset the sandbox: delete every member's test points and every sandbox transaction. Live points are not " +
        'touched. This cannot be undone.',
    }),
  );

  if (allowed.has('confirm_change')) {
    server.registerTool(
      'confirm_change',
      {
        description:
          'Make a change prepared earlier, after the user clearly agreed to its summary. Never call it on your ' +
          'own initiative or for a change the user did not see. A retry with the same confirmationId returns ' +
          'the same result instead of changing anything twice.',
        inputSchema: z.object({ confirmationId: z.string().min(1).max(100) }).strict(),
        outputSchema: APPLIED,
        annotations: APPLY,
      },
      async (args: { confirmationId: string }, extra: ToolExtra) => {
        try {
          const signal = combineSignal(extra);
          const change = await core.getChange(args.confirmationId, { signal }).catch((error: unknown) => {
            // No pending change with this id: it expired, was cancelled, or was made already, which happens
            // when the user pressed Confirm on the OctaP card (MCP Apps hosts) and the model was not told.
            if (isOctaApiError(error) && (error.statusCode === 404 || error.statusCode === 409))
              throw new WriteInputError(GONE_CONFIRMATION);
            throw error;
          });
          const answer = await core.applyChange(change, { signal });
          const applied = {
            done: true as const,
            summary: change.summary,
            voucher: isVoucher(answer) && !isCampaign(answer) ? voucherDetailOf(answer) : null,
            campaign: campaignIn(answer),
            outcomes: outcomesOf(answer),
            batch: batchIn(answer),
            sandbox: sandboxOf(answer),
          };
          return result('confirm_change', { ...applied, nextStep: nextStepAfter(applied) }, true);
        } catch (error) {
          return writeError('confirm_change', error);
        }
      },
    );
  }
}

/**
 * What the model should do after a change, so it never calls something live before it is: a voucher
 * or a batch publishes on-chain after Core answers, and only a read shows when it is done.
 */
export function nextStepAfter(applied: {
  voucher: { publishStatus?: string | null } | null;
  campaign: unknown;
  outcomes: unknown[] | null;
  sandbox: unknown;
}): string {
  if (applied.sandbox) return 'Tell the user the result. These are test points only; nothing real moved.';
  if (applied.outcomes)
    return (
      "Tell the user each voucher's result. Activated vouchers publish on-chain a few at a time: read the batch " +
      'with get_voucher_batch before saying they are live.'
    );
  if (applied.voucher?.publishStatus === 'PUBLISHING')
    return (
      'The voucher is being published on-chain. Read it with get_voucher in a few seconds, and say it is live ' +
      'only once publishStatus is PUBLISHED.'
    );
  if (applied.voucher) return 'Tell the user what changed. Read it with get_voucher if they ask to check it.';
  if (applied.campaign) return 'Tell the user what changed. Read it with get_campaign if they ask to check it.';
  return 'Tell the user what changed. Read it again with the matching read tool before calling it done.';
}

const TRANSITION_FROM: Record<string, readonly string[]> = {
  activate: ['DRAFT'],
  pause: ['ACTIVE'],
  resume: ['PAUSED'],
};

/**
 * Why Core would refuse `action` on this campaign, or null. Activating or resuming needs time left
 * (`endsAt` not reached); pausing, a window not yet past.
 */
function transitionProblem(action: string, campaign: CampaignView, now = Date.now()): string | null {
  if (!TRANSITION_FROM[action]?.includes(campaign.status)) return `can't ${action} while it is ${campaign.status}`;
  const endsAt = Date.parse(campaign.endsAt);
  if ((action === 'activate' || action === 'resume') && endsAt <= now)
    return 'has already reached its end time; end or archive it instead';
  if (action === 'pause' && endsAt < now) return 'is past its end time; end or archive it instead';
  return null;
}

/** The submission an Owner decides on; Core refuses it if it changed since (409). */
function pendingApproval(voucher: VoucherDto): string {
  if (voucher.status !== 'PENDING_APPROVAL' || voucher.approval?.status !== 'PENDING' || !voucher.approval.id)
    throw new WriteInputError(`Voucher "${voucher.title}" is ${voucher.status}, not waiting for approval.`);
  return voucher.approval.id;
}

/** The batch a batch import or a batch action answered with. */
function batchIn(answer: unknown): { batchId: string; name: string | null } | null {
  const batch = (answer as { batch?: { id?: unknown; name?: unknown } | null } | null)?.batch;
  return batch && typeof batch.id === 'string'
    ? { batchId: batch.id, name: typeof batch.name === 'string' ? batch.name : null }
    : null;
}

/** Each voucher's result, from a batch import (`items`) or a batch action (`vouchers`). */
function outcomesOf(answer: unknown): Array<{ code: string | null; result: string; reason: string | null }> | null {
  const value = answer as { items?: unknown; vouchers?: unknown } | null;
  if (Array.isArray(value?.items))
    return (value.items as Array<{ code?: string | null; status?: string; error?: { message?: string } }>).map(
      (item) => ({ code: item.code ?? null, result: item.status ?? 'unknown', reason: item.error?.message ?? null }),
    );
  if (Array.isArray(value?.vouchers) && !isVoucher(value))
    return (value.vouchers as Array<{ code?: string; outcome?: string; reason?: string | null }>).map((voucher) => ({
      code: voucher.code ?? null,
      result: voucher.outcome ?? 'unknown',
      reason: voucher.reason ?? null,
    }));
  return null;
}

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;

/**
 * A list for a change's summary that stays short: as many entries as fit in `room` characters, then
 * "and N more". Core takes a summary of at most 1,000 characters, and a batch has up to 100 vouchers.
 */
export function shortList(entries: readonly string[], room = 400, separator = ', '): string {
  const shown: string[] = [];
  let length = 0;
  for (const entry of entries) {
    const added = (shown.length ? separator.length : 0) + entry.length;
    if (shown.length > 0 && length + added > room) break;
    shown.push(entry);
    length += added;
  }
  const more = entries.length - shown.length;
  return shown.join(separator) + (more > 0 ? `${separator}and ${more} more` : '');
}

const REFUND_FIELDS = {
  allowUnused: 'refund unused vouchers',
  allowExpired: 'refund expired vouchers',
  allowRedeemed: 'refund redeemed vouchers',
  restockUnused: 'return refunded unused vouchers to supply',
  refundWindowDays: 'refund window (days after claim)',
} as const;

const show = (value: unknown) =>
  value === null ? 'none' : value === true ? 'on' : value === false ? 'off' : String(value);

/** A URL without its query string, which often carries a token. */
function withoutQuery(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return 'the endpoint';
  }
}

/** A campaign (`CampaignDto`): it has a window and a boost, which no voucher has. */
function isCampaign(value: unknown): value is CampaignView {
  return typeof value === 'object' && value !== null && 'endsAt' in value && 'multiplierBps' in value;
}

/** The campaign a change answered with: the campaign itself, or a campaign voucher action's `campaign`. */
function campaignIn(answer: unknown) {
  if (isCampaign(answer)) return campaignOf(answer);
  const nested = (answer as { campaign?: unknown } | null)?.campaign;
  return isCampaign(nested) ? campaignOf(nested) : null;
}

function isVoucher(value: unknown): value is VoucherDto {
  return (
    typeof value === 'object' && value !== null && typeof (value as VoucherDto).id === 'string' && 'status' in value
  );
}

const definedOnly = (value: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined));

const FIELD_LABELS: Record<string, string> = {
  code: 'code',
  title: 'title',
  description: 'description',
  pointsCost: 'points cost',
  discountType: 'discount type',
  discountValue: 'discount value',
  totalSupply: 'total supply',
  perMemberLimit: 'limit per member',
  startsAt: 'starts',
  expiresAt: 'claims close',
  validForDays: 'valid for days after issue',
  kind: 'kind',
  minOrderVnd: 'minimum order (VND)',
  maxDiscountVnd: 'at most off (VND)',
  appliesTo: 'applies to',
  item: 'item',
  buyQuantity: 'buy',
  getQuantity: 'get free',
  priceVnd: 'special price (VND)',
  benefit: 'what the member gets',
};

/**
 * The Core fields of a voucher create or change: `discountType` and `terms` from the offer fields, the
 * way the console's form builds them. Terms are written only when an offer field is given (or the
 * discount type of a voucher that has terms changes); a change merges into the voucher's own terms.
 * Refuses, with a message the model can act on, what the console's form would refuse.
 */
export function offerFields<Fields extends Record<string, unknown>>(
  fields: Fields,
  existing?: Pick<VoucherDto, 'discountType' | 'terms'>,
): Record<string, unknown> {
  const rest: Record<string, unknown> = Object.fromEntries(
    Object.entries(fields).filter(([key]) => !(OFFER_KEYS as string[]).includes(key)),
  );
  const offered = OFFER_KEYS.filter((key) => fields[key] !== undefined);
  const ownTerms =
    existing?.terms && (existing.terms as { schema?: unknown }).schema === BENEFIT_SCHEMA ? existing.terms : null;
  if (offered.length === 0 && !(ownTerms && rest.discountType !== undefined)) {
    if (!existing && rest.discountType === undefined)
      throw new WriteInputError(
        'Say what the voucher gives: a discountType (PERCENTAGE, FIXED_AMOUNT or FREE_ITEM), or a kind such as ' +
          'BUY_X_GET_Y, FREE_SHIPPING, FIXED_PRICE or CUSTOM.',
      );
    return rest;
  }

  const given = fields.kind as BenefitKind | undefined;
  const discountType = rest.discountType as string | undefined;
  const kind =
    given ??
    (discountType ? KIND_OF_DISCOUNT[discountType] : undefined) ??
    ((ownTerms as { kind?: BenefitKind } | null)?.kind &&
    BENEFIT_KINDS.includes((ownTerms as { kind: BenefitKind }).kind)
      ? (ownTerms as { kind: BenefitKind }).kind
      : undefined) ??
    (existing?.discountType ? KIND_OF_DISCOUNT[existing.discountType] : undefined);
  if (!kind) throw new WriteInputError('Say which kind of voucher it is (kind), or give its discountType.');

  const wanted = DISCOUNT_OF[kind];
  if (wanted) {
    if (discountType && discountType !== wanted)
      throw new WriteInputError(`A ${kind} voucher has discountType ${wanted}, not ${discountType}.`);
    if (!existing || (existing.discountType ?? null) !== wanted) rest.discountType = wanted;
  } else {
    if (discountType) throw new WriteInputError(`A ${kind} voucher has no discountType: leave it out.`);
    if (existing?.discountType)
      throw new WriteInputError(
        `This voucher is a ${existing.discountType} discount, and Core cannot take that away: create a new voucher ` +
          `for a ${kind} reward instead.`,
      );
  }

  const allowed = new Set(['minOrderVnd', 'appliesTo', ...KIND_FIELDS[kind]]);
  const wrong = offered.filter((key) => key !== 'kind' && !allowed.has(key));
  if (wrong.length > 0)
    throw new WriteInputError(
      `${wrong.join(', ')} ${wrong.length === 1 ? 'does' : 'do'} not apply to a ${kind} voucher.`,
    );

  // The voucher's own terms first, keeping only what still applies to the kind; then what changed.
  const terms: Record<string, unknown> = { schema: BENEFIT_SCHEMA, kind };
  for (const key of allowed) {
    const value = fields[key] !== undefined ? fields[key] : (ownTerms as Record<string, unknown> | null)?.[key];
    if (value !== undefined && value !== null) terms[key] = value;
  }
  if (kind === 'BUY_X_GET_Y') {
    terms.buyQuantity ??= 1;
    terms.getQuantity ??= 1;
  }
  // Only what is still missing, so the model asks for exactly that.
  const needs: Partial<Record<BenefitKind, Array<[string, string]>>> = {
    BUY_X_GET_Y: [['item', 'item (what is bought and given)']],
    FIXED_PRICE: [
      ['item', 'item (what the price is for)'],
      ['priceVnd', 'priceVnd (the special price)'],
    ],
    CUSTOM: [['benefit', 'benefit (what the member gets)']],
  };
  const missing = (needs[kind] ?? [])
    .filter(([key]) => !terms[key])
    .map(([, label]) => label)
    .join(' and ');
  if (missing)
    throw new WriteInputError(
      `A ${kind} voucher needs ${missing}. Ask the user for it; do not change the kind to do without it.`,
    );
  return { ...rest, terms };
}

/** The fields as the user should read them: every value, so nothing is changed unseen. */
function describeFields(fields: Record<string, unknown>): string {
  return Object.entries(fields)
    .filter(([key, value]) => value !== undefined && key in FIELD_LABELS)
    .map(([key, value]) => `${FIELD_LABELS[key]}: ${value === null ? 'none (no limit)' : String(value)}`)
    .join('; ');
}

/** The offer of a batch's vouchers for its summary: the one they share, so the user confirms what goes on-chain. */
function batchOffer(items: Array<Record<string, unknown>>): string {
  const offerOf = (item: Record<string, unknown>) =>
    describeFields(
      Object.fromEntries(
        Object.entries(item).filter(
          ([key]) => key === 'discountType' || key === 'discountValue' || (OFFER_KEYS as string[]).includes(key),
        ),
      ),
    );
  const offers = [...new Set(items.map(offerOf))];
  if (offers.length === 1) return offers[0] ? ` Each: ${offers[0]}.` : '';
  return ' Their offers differ: check each voucher once it is imported.';
}

/** A request the tool itself refuses before asking Core, with a message the model can act on. */
class WriteInputError extends Error {}

const OPEN_ON_ACTIVATION = 'to open it as soon as it is activated, leave startsAt out';

const timeOf = (value: unknown) => (value == null ? null : Date.parse(String(value)));

/** Core never changes a published voucher's dates (409), so its card could not be confirmed either. */
function refusePublishedDates(changes: { startsAt?: unknown; expiresAt?: unknown }, voucher: VoucherDto): void {
  if (voucher.publishStatus !== 'PUBLISHING' && voucher.publishStatus !== 'PUBLISHED') return;
  for (const key of ['startsAt', 'expiresAt'] as const)
    if (changes[key] !== undefined && timeOf(changes[key]) !== timeOf(voucher[key]))
      throw new WriteInputError(`${key} can't change once a voucher is published: create a new voucher instead.`);
}

/**
 * Refuses a time that has passed before the user is asked to confirm it: Core only checks it on the write
 * itself, so its card could never be confirmed. No grace here, unlike Core's few minutes: those are for
 * the time the user takes to confirm. A time the record already has (`current`) is sent back as it is.
 */
function refusePast(
  dates: { startsAt?: unknown; endsAt?: unknown; expiresAt?: unknown },
  startNow: string,
  current: { startsAt?: unknown; expiresAt?: unknown } = {},
  now = Date.now(),
): void {
  const saved: Record<string, unknown> = { ...current };
  for (const key of ['startsAt', 'endsAt', 'expiresAt'] as const) {
    const value = dates[key];
    if (typeof value !== 'string' || Date.parse(value) >= now) continue;
    if (timeOf(saved[key]) === timeOf(value)) continue;
    const offset = /[+-]\d{2}:\d{2}$/.exec(value)?.[0] ?? 'Z';
    throw new WriteInputError(
      `${key} ${value} has already passed: it is ${isoAtOffset(now, offset)} now. ` +
        (key === 'startsAt' ? `Instead, ${startNow}, or give a later time.` : 'Give a later time.'),
    );
  }
}

/** What `confirm_change` says when the change is no longer pending (exported for the tests). */
export const GONE_CONFIRMATION =
  'This change is no longer waiting for confirmation: it expired, was cancelled, or was already made (the ' +
  'user may have pressed Confirm on the OctaP card). Read the record first (list_vouchers with its code, ' +
  'get_voucher_batch, list_campaigns) and tell the user what you find; prepare it again only if it was not made.';

/**
 * A bounded, model-safe error for a write. Unlike a read, a refused change needs its reason to be
 * fixed, so Core's own message is passed on for a 400 or 409: Core writes those for the merchant, and
 * they never hold a secret.
 */
function writeError(tool: string, error: unknown) {
  const text = (message: string) => ({ isError: true as const, content: [{ type: 'text' as const, text: message }] });
  if (error instanceof WriteInputError) return text(error.message);
  if (isOctaApiError(error)) {
    console.error(JSON.stringify({ event: 'core_api_error', tool, status: error.statusCode }));
    const reason = coreMessage(error.responseBody);
    switch (error.statusCode) {
      case 400:
      case 409:
      case 422:
        return text(`Core refused this change${reason ? `: ${reason}` : '.'}`);
      case 401:
        return text('The sign-in expired. Ask the user to sign in again from their MCP client.');
      case 402:
        // The organization's license (OCT-329): a feature its plan doesn't include, or a limit used up.
        return text(
          `The organization's license doesn't allow this${reason ? `: ${reason}` : '.'} An Owner can upgrade or ` +
            'renew it in the console.',
        );
      case 403:
        return text(
          `Core refused this change${reason ? `: ${reason}` : ''}. The signed-in role may not do this, or this ` +
            'connection was allowed to read only.',
        );
      case 404:
        return text(
          'Not found in the connected organization: no such item, or the pending change expired. Prepare it again.',
        );
      case 429:
        return text('Rate limited; do not retry this call in this turn.');
      default:
        return text(
          'Core is temporarily unavailable; the change was not confirmed as made. Do not retry in this turn.',
        );
    }
  }
  console.error(JSON.stringify({ event: 'core_request_failed', tool }));
  return text('Core could not complete this change. Check the local server logs.');
}

function coreMessage(body: unknown): string | null {
  const message = (body as { message?: unknown } | null)?.message;
  const value = Array.isArray(message) ? message.join('; ') : message;
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 300) : null;
}

/** A sandbox earn, redemption or reset (OCT-433), by its `isSandbox` mark; null for any other change. */
function sandboxOf(answer: unknown) {
  const value = answer as Record<string, unknown> | null;
  if (!value || value.isSandbox !== true) return null;
  const number = (key: string) => (typeof value[key] === 'number' ? (value[key] as number) : null);
  const text = (key: string) => (typeof value[key] === 'string' ? (value[key] as string) : null);
  return {
    transactionId: text('transactionId'),
    status: text('status'),
    pointsEarned: number('pointsEarned'),
    pointsRedeemed: number('pointsRedeemed'),
    newBalance: number('newBalance'),
    balancesCleared: number('balancesCleared'),
    transactionsCleared: number('transactionsCleared'),
  };
}
