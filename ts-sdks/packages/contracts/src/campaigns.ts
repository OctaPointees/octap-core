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
/** The most detail pictures a campaign has, besides its cover. */
export const CAMPAIGN_MAX_DETAIL_IMAGES = 8;
/** The largest picture Core takes: 5 MB. */
export const CAMPAIGN_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
/** The picture formats Core takes, checked by their content too. */
export const CAMPAIGN_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;
export type CampaignImageType = (typeof CAMPAIGN_IMAGE_TYPES)[number];
/** A campaign's cover (`COVER`, one at most) or one of its detail pictures (`DETAIL`). */
export type CampaignImageKind = 'COVER' | 'DETAIL';

/**
 * A picture of a campaign. `url` is public: anyone with it can load the picture, so a store's website
 * or the member app can show it. It never changes; a new picture gets a new one.
 */
export interface CampaignImageDto {
  id: string;
  kind: CampaignImageKind;
  /** Absolute when Core knows its public address (`PUBLIC_API_URL`), else a path on Core. */
  url: string;
  contentType: CampaignImageType;
  byteSize: number;
  /** Detail pictures in the order they were added, from 0; the cover is 0. */
  position: number;
  createdAt: string;
}

/**
 * A named, time-boxed promotion (OCT-340). It may boost earn, group vouchers, or both:
 * - Earn: an earn that sends this campaign's id as `campaignId` gets `multiplierBps` on top of the
 *   program's rate, while the campaign is ACTIVE and `startsAt <= now <= endsAt`. Otherwise the earn is
 *   refused (422), never earned at the base rate instead. With `autoApply`, an earn that sends
 *   `preferAutoApply: true` gets it too, while it is live, in place of the one it names.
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
   * Its boost also applies, while it is live, to an earn that sends `preferAutoApply: true`, in place of
   * the campaign that earn names. Never without a multiplier. One at a time: the windows of an
   * organization's ACTIVE or PAUSED campaigns that apply on their own never overlap (409 otherwise).
   */
  autoApply: boolean;
  /** Whether an earn naming it is boosted right now: ACTIVE, within its window, with a multiplier. */
  earnBoostLive: boolean;
  /** Its cover picture, or `null`. */
  coverImage: CampaignImageDto | null;
  /** Its detail pictures, in order (up to `CAMPAIGN_MAX_DETAIL_IMAGES`). */
  images: CampaignImageDto[];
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
  /** ISO 8601. Now or later: a start in the past is refused (a few minutes are allowed for clock differences). */
  startsAt: string;
  /** ISO 8601, after `startsAt` and in the future. */
  endsAt: string;
  /**
   * The earn boost, above 10000 (1x) and at most `CAMPAIGN_MAX_MULTIPLIER_BPS` (10x). Omit or `null` for
   * a campaign that only groups vouchers.
   * @TJS-type ["integer", "null"]
   */
  multiplierBps?: number | null;
  /**
   * Also boost the earns that send `preferAutoApply: true`, while it is live. Needs `multiplierBps`.
   * Defaults to `false`. Activating it is refused (409) while another campaign applying on its own is
   * ACTIVE or PAUSED with a window that overlaps its own.
   */
  autoApply?: boolean;
}

/**
 * Changes to a campaign; send only what changes. Who may change what follows its status:
 * - DRAFT: everything, by the Owner or a Business Developer. Nothing has been approved yet.
 * - ACTIVE or PAUSED: only the Owner, who approved it. `name`, `description`, `autoApply` and a later or
 *   earlier `endsAt` (still in the future). `startsAt` and `multiplierBps` were approved and earned with,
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
  /**
   * On an ACTIVE or PAUSED campaign, turning it on, or moving the end of one that has it, is refused
   * (409) when its window would overlap another campaign applying on its own, ACTIVE or PAUSED.
   */
  autoApply?: boolean;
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
