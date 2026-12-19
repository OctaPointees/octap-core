/**
 * One-time codes (OCT-423): a 6-digit code sent to a phone number by SMS or to an email address,
 * valid 5 minutes and usable once. Core keeps only a hash of the code. Until a real provider is set
 * up, delivery is mocked: each message is kept as a test message, which a System Admin reads on dev
 * and staging (`GET /v1/platform/test-messages`). Mock delivery is refused on mainnet.
 */

export type OneTimeCodeChannel = 'SMS' | 'EMAIL';

/**
 * What a code is for. `TEST` is a code a System Admin sends from the test-message page;
 * `PHONE_VERIFY` a customer's code to prove their number; `CONSOLE_PHONE_VERIFY` a console user's
 * code to prove theirs before applying for an organization (its own purpose, so a code a customer
 * types elsewhere never verifies a console account); `SENSITIVE_CHANGE` the code a console user gets
 * at their own sign-in email before a change that affects the business's customers.
 */
export type OneTimeCodePurpose = 'TEST' | 'PHONE_VERIFY' | 'CONSOLE_PHONE_VERIFY' | 'SENSITIVE_CHANGE';

/** How long a code is valid. */
export const ONE_TIME_CODE_TTL_MS = 5 * 60 * 1000;
/** Wrong tries a code takes before it stops working. */
export const ONE_TIME_CODE_MAX_ATTEMPTS = 5;
/** The wait before another code can be sent to the same destination, for the same purpose. */
export const ONE_TIME_CODE_RESEND_MS = 60 * 1000;
/** Codes one destination can be sent in an hour. */
export const ONE_TIME_CODES_PER_HOUR = 5;
/**
 * How long a right email code lets the same person, in the same console session and business, make
 * changes that need one (`EMAIL_CODE_REQUIRED`) without another code.
 */
export const EMAIL_CODE_WINDOW_MS = 10 * 60 * 1000;

/**
 * The 403 `code` of a console change that needs a code from the user's own sign-in email first:
 * ask for one (`POST /v1/console/organizations/:id/verification-code`), send it back
 * (`POST …/verification`), then repeat the change. Nothing was changed.
 */
export const EMAIL_CODE_REQUIRED = 'EMAIL_CODE_REQUIRED';

/** The 403 body of a change refused for want of an email code. */
export interface EmailCodeRequiredError {
  statusCode: 403;
  error: 'Forbidden';
  code: typeof EMAIL_CODE_REQUIRED;
  message: string;
}

/** `POST /v1/console/organizations/:id/verification-code`: where the code went, masked. */
export interface EmailCodeSent {
  sentTo: string;
  expiresAt: string;
  /** When another code can be asked for. */
  resendAfter: string;
}

/** `POST /v1/console/organizations/:id/verification`. */
export interface EmailCodeCheck {
  /** The 6-digit code from the email. */
  code: string;
}

/** A right code: changes that need one are allowed until `verifiedUntil`. */
export interface EmailCodeVerified {
  verifiedUntil: string;
}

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
  /** The code was really emailed too (`OTP_DELIVERY=smtp`); false: only kept here, never sent. */
  emailed: boolean;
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
