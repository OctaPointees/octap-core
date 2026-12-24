import type { VoucherBatchActionResult, VoucherDto } from './rewards.js';

/**
 * DRAFT until an Owner activates it, which approves it. ACTIVE and PAUSED move back and forth;
 * ENDED (by the Owner, or automatically once `endsAt` has passed) and ARCHIVED are final.
 */
export type CampaignStatus = 'DRAFT' | 'ACTIVE' | 'PAUSED' | 'ENDED' | 'ARCHIVED';

/** The most an earn may be boosted: 10x, enforced on-chain too. */
export const CAMPAIGN_MAX_MULTIPLIER_BPS = 100_000;
export const CAMPAIGN_MAX_NAME_LENGTH = 160;
export const CAMPAIGN_MAX_DESCRIPTION_LENGTH = 2000;
/** A campaign's `metadata`: at most this many keys. */
export const CAMPAIGN_METADATA_MAX_KEYS = 20;
/** A `metadata` key: 1 to 40 letters, digits, `_`, `-` or `.`; not `__proto__`, `constructor` or `prototype`. */
export const CAMPAIGN_METADATA_MAX_KEY_LENGTH = 40;
export const CAMPAIGN_METADATA_KEY_PATTERN = /^[A-Za-z0-9_.-]{1,40}$/;
/** A `metadata` value: a string of at most this many characters. */
export const CAMPAIGN_METADATA_MAX_VALUE_LENGTH = 500;

/**
 * A named, time-boxed promotion (OCT-340). It may boost earn, group vouchers, or both:
 * - Earn: an earn that sends this campaign's id as `campaignId` gets `multiplierBps` on top of the
 *   program's rate, while the campaign is ACTIVE and `startsAt <= now <= endsAt`. Otherwise the earn is
 *   refused (422), never earned at the base rate instead. With `autoApply`, an earn that names no
 *   campaign gets it too, while it is live.
 * - Vouchers: a voucher created with `campaignId`, alone or in a batch, belongs to it. An existing
 *   voucher can be added, moved from another campaign, or taken out (`CampaignVouchersRequest`).
 */
export interface CampaignDto {
  id: string;
  organizationId: string;
  name: string;
  description: string | null;
  status: CampaignStatus;
  startsAt: string;
  endsAt: string;
  /** 20000 is 2x. `null`: the campaign boosts no earn, it only groups vouchers. */
  multiplierBps: number | null;
  /**
   * Its boost also applies to an earn that names no campaign. When several auto-applied campaigns are
   * live, the earn gets the highest multiplier (then the one ending first). Never without a multiplier.
   */
  autoApply: boolean;
  /**
   * The store's own labels for its own systems, such as which customers or orders it means the
   * campaign for: `{ "segment": "gold", "min_order": "200000" }`. OctaP never reads them (an earn
   * naming the campaign is boosted whatever they say), members never see them, and they never go
   * on-chain. `{}` when none.
   */
  metadata: Record<string, string>;
  /** Whether an earn naming it is boosted right now: ACTIVE, within its window, with a multiplier. */
  earnBoostLive: boolean;
  createdByUserId: string | null;
  /** The Owner whose first activation approved it. */
  approvedByUserId: string | null;
  approvedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ListCampaignsRequest {
  /** Only campaigns that boost an earn right now (`earnBoostLive`). Defaults to `false`. */
  live?: boolean;
}

/** A campaign with its vouchers, in `code` order. */
export interface CampaignDetailDto extends CampaignDto {
  vouchers: VoucherDto[];
}

/** Created as a DRAFT; nothing is boosted until an Owner activates it. */
export interface CreateCampaignRequest {
  name: string;
  description?: string | null;
  /**
   * ISO 8601. Omit to start now: Core sets the time it creates the campaign, so `CampaignDto.startsAt` is
   * always a time. Not `null`, which on a voucher means no start limit. Otherwise now or later: a start
   * in the past is refused (a few minutes are allowed for clock differences).
   */
  startsAt?: string;
  /** ISO 8601, after `startsAt` and in the future. */
  endsAt: string;
  /**
   * The earn boost, above 10000 (1x) and at most `CAMPAIGN_MAX_MULTIPLIER_BPS` (10x). Omit or `null` for
   * a campaign that only groups vouchers.
   * @TJS-type ["integer", "null"]
   */
  multiplierBps?: number | null;
  /** Also boost earns that name no campaign, while it is live. Needs `multiplierBps`. Defaults to `false`. */
  autoApply?: boolean;
  /**
   * The store's own labels (`CampaignDto.metadata`): up to `CAMPAIGN_METADATA_MAX_KEYS` keys matching
   * `CAMPAIGN_METADATA_KEY_PATTERN`, each value a string of at most `CAMPAIGN_METADATA_MAX_VALUE_LENGTH`
   * characters. Defaults to `{}`.
   */
  metadata?: Record<string, string>;
}

/**
 * Changes to a campaign; send only what changes. Who may change what follows its status:
 * - DRAFT: everything, by the Owner or a Business Developer. Nothing has been approved yet.
 * - ACTIVE or PAUSED: only the Owner, who approved it. `name`, `description`, `autoApply` and a later or
 *   earlier `endsAt` (still in the future), and `metadata`. `startsAt` and `multiplierBps` were approved and earned with,
 *   so they stay: end the campaign and create another instead.
 * - ENDED or ARCHIVED: nothing.
 * Every change is in the audit log with its old and new values.
 */
export interface UpdateCampaignRequest {
  name?: string;
  description?: string | null;
  /** ISO 8601. DRAFT only. */
  startsAt?: string;
  /** ISO 8601, after `startsAt` and in the future. */
  endsAt?: string;
  /**
   * DRAFT only.
   * @TJS-type ["integer", "null"]
   */
  multiplierBps?: number | null;
  autoApply?: boolean;
  /** Replaces the whole `metadata`; `{}` clears it. */
  metadata?: Record<string, string>;
}

/** The most vouchers one add or remove call takes. */
export const CAMPAIGN_VOUCHERS_MAX = 100;

/**
 * Vouchers to add to a campaign (a voucher in another campaign moves here) or to take out of it, by the
 * Owner or a Business Developer. All or nothing: one voucher that can't change refuses the call (409),
 * naming it, and one that isn't this organization's is a 404.
 * - Add: not an EXPIRED or ARCHIVED voucher, and only to an open campaign (not ENDED or ARCHIVED, its
 *   window not over), as when creating a voucher in it.
 * - Remove: only vouchers in this campaign; they are left in none.
 * A voucher's own dates, points and status don't change. Each move is in the audit log.
 */
export interface CampaignVouchersRequest {
  /** 1 to `CAMPAIGN_VOUCHERS_MAX` voucher ids. */
  voucherIds: string[];
}

/** `activate`, `pause`, `resume` or `archive` on every voucher of a campaign, with each voucher's outcome. */
export interface CampaignVoucherActionResponse {
  campaign: CampaignDto;
  vouchers: VoucherBatchActionResult[];
}
