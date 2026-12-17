import type { VerificationOutcome } from './onboarding.js';

/** The most files one founder change request takes. */
export const FOUNDER_CHANGE_MAX_DOCUMENTS = 5;
/** The largest file of a founder change request, like a registration certificate. */
export const FOUNDER_CHANGE_MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;

/**
 * Where a founder change stands:
 * - `PENDING`: waiting for a System Admin to check the documents;
 * - `AWAITING_VERIFICATION`: approved, waiting for the new founder to pass eKYC
 *   (`POST /v1/console/me/verification/attempts`);
 * - `APPLIED`: the new founder is the founder;
 * - `REJECTED` or `CANCELLED`: it ended without a change.
 */
export type FounderChangeState = 'PENDING' | 'AWAITING_VERIFICATION' | 'APPLIED' | 'REJECTED' | 'CANCELLED';

/** One file sent with a founder change request; the file itself only a System Admin opens. */
export interface FounderChangeDocument {
  id: string;
  mimetype: string;
  size: number;
  /** False once the request ended and the file was deleted. */
  available: boolean;
}

/** A person of a founder change, as the team sees them. */
export interface FounderChangePerson {
  id: string;
  email: string;
  fullName: string | null;
}

/**
 * A request to change the organization's founder (`GET /v1/console/organizations/:id/founder-change`):
 * the newest one, or none. Ownership isn't handed over: the new founder is already an Owner, and the
 * old one stays an Owner.
 */
export interface FounderChange {
  /** The change request's id (`TRANSFER_OWNERSHIP`). */
  id: string;
  state: FounderChangeState;
  requestedBy: FounderChangePerson;
  /** The founder when it was asked for. */
  previousFounder: FounderChangePerson | null;
  newFounder: FounderChangePerson;
  /** Whether the founder asked for it themself. When another Owner did, the founder may object. */
  requestedByFounder: boolean;
  reason: string;
  /** The founder's objection, for the System Admin to weigh; null when none. */
  objection: { reason: string; at: string } | null;
  /** Whether the new founder is a verified person (eKYC passed). */
  newFounderVerified: boolean;
  documents: FounderChangeDocument[];
  /** The System Admin's reason once decided. */
  reviewReason: string | null;
  createdAt: string;
  decidedAt: string | null;
  appliedAt: string | null;
}

/** `POST /v1/console/organizations/:id/founder-change/objection` body. */
export interface FounderChangeObjectionInput {
  reason: string;
}

/**
 * The person's own identity check (`GET /v1/console/me/verification`): whether eKYC verified them,
 * and their attempts. Used by the new founder of a founder change.
 */
export interface PersonVerification {
  verified: boolean;
  /** The name read from the card, once verified. */
  fullName: string | null;
  nationalIdLast4: string | null;
  attemptsLeft: number;
  lastAttempt: { outcome: VerificationOutcome; reasons: string[]; createdAt: string } | null;
  /** Where to email documents for a review by hand when the check can't verify them; null when unset. */
  reviewEmail: string | null;
}

/** `POST /v1/console/me/verification/challenge` body. */
export interface PersonVerificationChallengeInput {
  /** The consent wording version the person agreed to (`IDENTITY_CONSENT_VERSION`). */
  consentVersion: string;
}
