/**
 * One-time codes (OCT-423): a 6-digit code sent to a phone number by SMS or to an email address,
 * valid 5 minutes and usable once. Core keeps only a hash of the code. Until a real provider is set
 * up, delivery is mocked: each message is kept as a test message, which a System Admin reads on dev
 * and staging (`GET /v1/platform/test-messages`). Mock delivery is refused on mainnet.
 */

export type OneTimeCodeChannel = 'SMS' | 'EMAIL';

/**
 * What a code is for. `TEST` is a code a System Admin sends from the test-message page; `CAP_RAISE`
 * is the code an Owner gets at their own sign-in email to raise the budget cap without review.
 */
export type OneTimeCodePurpose = 'TEST' | 'PHONE_VERIFY' | 'CAP_RAISE';

/** How long a code is valid. */
export const ONE_TIME_CODE_TTL_MS = 5 * 60 * 1000;
/** Wrong tries a code takes before it stops working. */
export const ONE_TIME_CODE_MAX_ATTEMPTS = 5;
/** The wait before another code can be sent to the same destination, for the same purpose. */
export const ONE_TIME_CODE_RESEND_MS = 60 * 1000;
/** Codes one destination can be sent in an hour. */
export const ONE_TIME_CODES_PER_HOUR = 5;
/** How long a test message is kept. */
export const TEST_MESSAGE_RETENTION_MS = 24 * 60 * 60 * 1000;

/**
 * Where a test message's code stands: `WAITING` (can still be used), `USED`, `EXPIRED`, `REPLACED`
 * (a newer code was sent to the same destination) or `LOCKED` (too many wrong tries).
 */
export type TestMessageStatus = 'WAITING' | 'USED' | 'EXPIRED' | 'REPLACED' | 'LOCKED';

/** One message mock delivery kept instead of sending it. */
export interface TestMessage {
  id: string;
  channel: OneTimeCodeChannel;
  /** The phone number (`+84…`) or email address it was for. */
  destination: string;
  purpose: OneTimeCodePurpose;
  /** The text a real SMS or email would carry. */
  body: string;
  code: string;
  status: TestMessageStatus;
  /** Wrong tries so far. */
  attempts: number;
  createdAt: string;
  expiresAt: string;
  usedAt: string | null;
}

export interface TestMessagePage {
  items: TestMessage[];
  nextCursor: string | null;
}

/** `GET /v1/platform/test-messages`. */
export interface TestMessageQuery {
  channel?: OneTimeCodeChannel;
  /** Exact match, after the same normalization as when sending (`0912…` finds `+84912…`). */
  destination?: string;
  /** 1–100, default 50. */
  limit?: number;
  cursor?: string;
}

/** `POST /v1/platform/test-messages`: send a `TEST` code, to try the flow end to end. */
export interface SendTestCodeRequest {
  channel: OneTimeCodeChannel;
  destination: string;
}

/** A `TEST` code sent: read it on the test-message page. */
export interface SentTestCode {
  id: string;
  channel: OneTimeCodeChannel;
  /** As codes are kept under: `+84…`, or the email lowercased. */
  destination: string;
  expiresAt: string;
  /** When another code can be sent to this destination. */
  resendAfter: string;
}

/** `POST /v1/platform/test-messages/verify`: check a `TEST` code, as a sign-up form would. */
export interface VerifyTestCodeRequest {
  channel: OneTimeCodeChannel;
  destination: string;
  code: string;
}

export interface VerifyTestCodeResult {
  /** Right, and now used. Wrong, expired, replaced or locked all read `false`, never which. */
  valid: boolean;
}

/**
 * How codes are delivered here. `mock`: every code is a test message. `smtp`: email codes are
 * emailed and only SMS codes show as test messages. `off`: no codes.
 */
export interface TestMessagesStatus {
  delivery: 'mock' | 'smtp' | 'off';
}
