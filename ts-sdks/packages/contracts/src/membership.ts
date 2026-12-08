/** `OFF`: no levels (the default). `OCTAP`: OctaP runs them. `OWN_CODE`: your server sends them, OctaP shows them. */
export type MembershipMode = 'OFF' | 'OCTAP' | 'OWN_CODE';
/** What moves a customer up. `MANUAL`: nothing does, levels are set by hand. */
export type MembershipRule = 'POINTS_EARNED' | 'MONEY_SPENT' | 'PURCHASE_COUNT' | 'MANUAL';
/**
 * `NEVER`: every purchase counts, and no one moves down. `YEARLY`: purchases of the last 12 months
 * count, and a customer may move down 12 months after reaching their level.
 */
export type MembershipDowngrade = 'NEVER' | 'YEARLY';
/** Who decided a customer's level. `MANUAL` survives every automatic check until the Owner removes it. */
export type MembershipLevelSource = 'AUTOMATIC' | 'MANUAL' | 'OWN_CODE';
export type MembershipChangeCause =
  'MOVED_UP' | 'MOVED_DOWN' | 'SET_BY_OWNER' | 'SET_BY_SERVER' | 'MANUAL_REMOVED' | 'LEVEL_REMOVED';

export const MEMBERSHIP_MAX_LEVELS = 20;
export const MEMBERSHIP_MAX_LEVEL_NAME_LENGTH = 60;
export const MEMBERSHIP_MAX_REASON_LENGTH = 500;
/** A level's `multiplierBps` when it gives no extra points (1x). */
export const MEMBERSHIP_BASE_MULTIPLIER_BPS = 10_000;
/** The most a level's `multiplierBps` may be (10x). A level's and a campaign's boosts together are also capped at 10x. */
export const MEMBERSHIP_MAX_MULTIPLIER_BPS = 100_000;

export interface MembershipLevelDto {
  id: string;
  name: string;
  /**
   * What a customer must reach, in the rule's own unit: points, money in the program currency's smallest
   * unit (as `purchaseAmount`), or purchases. `null` while levels are set by hand.
   * @TJS-type ["integer", "null"]
   */
  target: number | null;
  /**
   * Extra points (OCT-411): the boost on every earn of a customer at this level, in basis points.
   * `10000` (1x) gives none, `15000` gives 1.5x, at most `100000` (10x). It applies while the mode is
   * `OCTAP` or `OWN_CODE`. With a campaign, the two extras are added: 1.5x and 2x give 2.5x, capped at 10x.
   */
  multiplierBps: number;
  /** Customers who hold it now. */
  customers: number;
}

export interface MembershipSettingsDto {
  mode: MembershipMode;
  /** `null` until a rule is picked. */
  rule: MembershipRule | null;
  downgrade: MembershipDowngrade;
  /** Lowest first. Kept while the mode is `OFF`. */
  levels: MembershipLevelDto[];
}

/** A starting point. Picking one only fills the form: what is saved is yours and never follows the template. */
export interface MembershipTemplateDto {
  rule: MembershipRule;
  downgrade: MembershipDowngrade;
  levels: { name: string; target: number | null; multiplierBps: number }[];
}

export interface MembershipLevelInput {
  /** An existing level's id; leave out for a new level. */
  id?: string;
  name: string;
  /** @TJS-type ["integer", "null"] */
  target?: number | null;
  /** Extra points, 10000–100000; leave out for none (10000, 1x). */
  multiplierBps?: number;
}

/** The whole settings, replaced at once. The order of `levels` is their order, lowest first. */
export interface MembershipSettingsInput {
  mode: MembershipMode;
  rule: MembershipRule | null;
  downgrade: MembershipDowngrade;
  levels: MembershipLevelInput[];
  /**
   * Every existing level left out of `levels`. One that customers hold needs `moveToLevelId`: the
   * existing level they get, or `null` for none.
   */
  removed?: {
    levelId: string;
    /** @TJS-type ["string", "null"] */
    moveToLevelId?: string | null;
  }[];
}

/** How many customers each level would have once these settings are on and everyone is checked. */
export interface MembershipPreviewDto {
  /** In the order of the request's `levels`. */
  levels: { name: string; customers: number }[];
  withoutLevel: number;
}

/** A customer's level as a read shows it. */
export interface MembershipCustomerLevel {
  id: string;
  name: string;
  source: MembershipLevelSource;
  reachedAt: string | null;
  /** The level's extra points: `10000` (1x) for none. */
  multiplierBps: number;
}

export interface MembershipProgressDto {
  mode: MembershipMode;
  /** `null`: no level, or the feature is off. */
  level: MembershipCustomerLevel | null;
  /** `null` unless OctaP runs the levels by a rule that counts something. */
  progress: {
    rule: MembershipRule;
    /** What counts so far. */
    total: number;
    /** Only purchases from this moment on count; `null` for all of them. */
    countedSince: string | null;
    /** The next level up, or `null` at the highest. */
    next: { id: string; name: string; target: number; remaining: number; multiplierBps: number } | null;
    /** When this customer may move down, or `null` if never. */
    nextDownCheckAt: string | null;
  } | null;
}

export interface SetMembershipLevelInput {
  /**
   * `null` for no level.
   * @TJS-type ["string", "null"]
   */
  levelId: string | null;
  /**
   * Why, kept in the history. No personal data. Required when the Owner sets a level in the console;
   * optional with an API key.
   */
  reason?: string;
}

/** A customer reading their own level: the token `getIdToken()` of `@octap/browser-sdk` returns. */
export interface MyMembershipInput {
  organizationId: string;
  idToken: string;
}

export interface MembershipLevelChangeDto {
  id: string;
  from: { id: string; name: string } | null;
  to: { id: string; name: string } | null;
  cause: MembershipChangeCause;
  actorType: 'USER' | 'CREDENTIAL' | 'SYSTEM' | 'MEMBER';
  actorId: string | null;
  reason: string | null;
  /**
   * For an automatic move: what was counted, and the target it was compared with. After a refund,
   * `reversedTransactionId` names the reversed earn that lowered the level.
   */
  rule: {
    rule: MembershipRule;
    total: number;
    target: number | null;
    countedSince: string | null;
    reversedTransactionId?: string;
  } | null;
  createdAt: string;
}

export interface MembershipHistoryQuery {
  /** 1–100, 25 by default. */
  limit?: number;
  /** The last row's id from the previous page. */
  cursor?: string;
}

/** Newest first. */
export interface MembershipHistoryPage {
  items: MembershipLevelChangeDto[];
  nextCursor: string | null;
}
