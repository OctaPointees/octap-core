import type { ReversalReason } from './reasons.js';
import type { LedgerRecord } from './ledger.js';
import type { MarketingChannel } from './identity.js';
import type { ReceiptChain, ReceiptStepKind, ReceiptVoucherStatus } from './receipts.js';

/**
 * The member portal: one customer's own points and vouchers at every shop that uses OctaP, read
 * with a portal session (`aud = "octap:member-portal"`), never with a shop's key or a customer
 * token. Each shop's points are its own promise: no response adds points up across shops.
 */

/** `POST /v1/identity/portal/sign-in/complete`. `token` is null for someone who is a member nowhere. */
export interface MemberPortalSignInResult {
  token: string | null;
  /** Seconds since the epoch. Null with no token. */
  expiresAt: number | null;
}

/** `GET /v1/me`: the customer's own profile. */
export interface MemberPortalProfile {
  displayName: string | null;
  email: string | null;
  avatarUrl: string | null;
  /** The customer's own verified number. */
  phoneNumber: string | null;
}

/** A shop as its members see it. */
export interface MemberPortalShop {
  name: string;
  logoUrl: string | null;
  /** Only once the business's identity check reports it. */
  verifiedBusiness: boolean;
  /** "Go to <Shop>'s website": the first website the shop signs customers in on. Null when none, or closed. */
  websiteUrl: string | null;
  /**
   * PAUSED: OctaP suspended the shop (OCT-439). Points, vouchers and history stay readable and are
   * kept, but nothing can be earned or redeemed until it is back. OctaP doesn't tell members; the shop
   * does. CLOSED: the shop no longer runs rewards (archived); its history stays readable.
   */
  status: 'ACTIVE' | 'PAUSED' | 'CLOSED';
  /**
   * When an ACTIVE shop stops running rewards, because it is closing; null otherwise. Until then the
   * member uses the points and vouchers they hold, but earns no new ones.
   */
  closesAt: string | null;
}

export interface MemberPortalExpiring {
  points: number;
  expiresAt: string;
}

/** One shop's membership, from `GET /v1/me/programs`. */
export interface MemberPortalProgram {
  membershipId: string;
  shop: MemberPortalShop;
  /** Points the public record holds now. */
  points: number;
  /** Points still being recorded ("+400 on the way"). */
  pointsOnTheWay: number;
  /** "1 point = X ₫ off". */
  pointValueVnd: number;
  /** The membership level, when the shop runs levels. */
  levelName: string | null;
  /** Points ending within the next 30 days, soonest first. */
  expiring: MemberPortalExpiring[];
  /** Whether this shop may see the customer's phone number. */
  sharesPhone: boolean;
  /**
   * Whether this shop may send the customer offers on each channel. A channel the shop doesn't ask
   * about can only be turned off here, never on.
   */
  marketing: { email: boolean; sms: boolean; zalo: boolean; channels: MarketingChannel[] };
  /** The latest points change or voucher here: shops are listed by it, newest first. */
  lastActivityAt: string;
  /**
   * Where this customer's points at this shop sit in the public record, so their own browser can
   * read it and "Double-check this balance" without asking OctaP. Only ever this customer's own.
   */
  chain: ReceiptChain;
  /**
   * The shop's rules in force and the changes it announced (role gaps, Hiếu 2026-12-21): show each
   * upcoming one as "From <effectiveAt>, …". A change that gives members less waits out the notice
   * period, so only those are ever upcoming. Null when the shop has no live program.
   */
  rules?: MemberPortalProgramRules | null;
}

/** One set of a shop's rules, as its members read them. */
export interface MemberPortalRules {
  /** % back in basis points of the purchase value. */
  earnBps: number;
  /** Whole ₫ off one point is worth. */
  pointValueVnd: number;
  /** Months until points expire; null when they never do or the program counts in days. */
  expiryMonths: number | null;
  /** Only for a program set up in days. Both null: points never expire. */
  expiryDays: number | null;
}

export interface MemberPortalProgramRules {
  current: MemberPortalRules;
  /** Announced changes, soonest first, each with the whole rules it leads to. */
  upcoming: Array<MemberPortalRules & { effectiveAt: string }>;
}

export interface MemberPortalProgramsResponse {
  programs: MemberPortalProgram[];
}

/** One line of a shop's history, from `GET /v1/me/programs/:membershipId/activity`. */
export interface MemberPortalActivity {
  /** The transaction: what a dispute about this line names (`transactionId`). */
  transactionId?: string;
  /**
   * True on a confirmed spend or voucher claim nothing reversed: the member may report it as returned
   * or not theirs (role gaps). False on any other line.
   */
  disputable?: boolean;
  kind: ReceiptStepKind;
  points: number | null;
  at: string;
  /** What the customer paid, in ₫, for points earned on a purchase. */
  purchaseVnd: number | null;
  /** The shop's order number ("Order A-1029"). Shown to the signed-in customer only. */
  orderReference: string | null;
  /** The level that added bonus points to this purchase. */
  levelBonus: { levelName: string; points: number } | null;
  /**
   * Why the shop reversed it, on a reversal made from its console with a reason the member is told
   * (`REVERSAL_REASONS_SHOWN`); null otherwise, and on any other line.
   */
  reversalReason?: ReversalReason | null;
  ledger: LedgerRecord | null;
  /**
   * Present, and true, on points earned that wait for the shop to top up its points budget: they
   * count in `pointsOnTheWay`, and arrive once it does, or the earn fails after 72 hours.
   */
  awaitingBudget?: true;
  /** This line's public receipt page (`/r/t/<token>`). Null while receipts are off. */
  receiptPath: string | null;
}

export interface MemberPortalActivityResponse {
  items: MemberPortalActivity[];
  /** Pass as `before` for older lines. Null at the end. */
  nextCursor: string | null;
}

/** One of the customer's vouchers, from `GET /v1/me/vouchers`. */
export interface MemberPortalVoucher {
  /** This copy: what a dispute about it names (`voucherOwnershipId`). */
  voucherOwnershipId?: string;
  /**
   * True on a used copy with no replacement yet: the member may report it as not working or not
   * theirs (role gaps).
   */
  disputable?: boolean;
  membershipId: string;
  shopName: string;
  title: string;
  description: string | null;
  status: ReceiptVoucherStatus;
  expiresAt: string | null;
  serialCode: string;
  /** The voucher's public receipt page (`/r/<serial>`). */
  receiptPath: string;
}

/**
 * `PUT /v1/me/programs/:membershipId/marketing`: the customer turns one channel's offers from this
 * shop on or off.
 */
export interface MemberPortalMarketingRequest {
  channel: MarketingChannel;
  consent: boolean;
}

export interface MemberPortalMarketing {
  membershipId: string;
  marketing: { email: boolean; sms: boolean; zalo: boolean; channels: MarketingChannel[] };
}

/** `DELETE /v1/me/programs/:membershipId/phone-sharing`: this shop no longer sees the number. */
export interface MemberPortalPhoneSharing {
  membershipId: string;
  sharesPhone: false;
}

export interface MemberPortalVouchersResponse {
  vouchers: MemberPortalVoucher[];
}
