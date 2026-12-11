/**
 * Business onboarding: the console user's phone number, the organization limit, and the eKYC check
 * of the person behind an organization (their CCCD, a liveness check and a face match).
 */

/** How many organizations one account may own or have waiting for approval at once. */
export const ORGANIZATIONS_PER_ACCOUNT = 5;
/** Failed eKYC attempts an organization gets before it goes to a System Admin. */
export const VERIFICATION_ATTEMPTS = 5;
/** Days the photos of a verification waiting for review are kept, at most. */
export const VERIFICATION_EVIDENCE_RETENTION_DAYS = 30;

/**
 * Whether OctaP checked who is behind the organization. `NOT_VERIFIED` until eKYC passes;
 * `IN_REVIEW` while a System Admin looks at an unsure or repeatedly failed check; `VERIFIED` once
 * eKYC passed or the System Admin accepted it; `REJECTED` when the System Admin refused it.
 */
export type OrganizationVerificationStatus = 'NOT_VERIFIED' | 'IN_REVIEW' | 'VERIFIED' | 'REJECTED';

/** One eKYC attempt's outcome, as the eKYC service decided it. */
export type VerificationOutcome = 'PASSED' | 'REVIEW' | 'FAILED';

/**
 * Why an attempt did not pass, from the eKYC service: `challenge_invalid`, `challenge_expired`,
 * `frames_mismatch`, `no_face`, `multiple_faces`, `action_not_performed`,
 * `different_person_in_frames`, `spoof_suspected`, `face_mismatch`, `national_id_mismatch`
 * (failed), and `face_match_uncertain`, `portrait_not_found`, `id_unreadable`,
 * `id_read_by_ocr_only`, `id_sources_disagree`, `id_expired`, `name_mismatch`, `name_unreadable`
 * (review).
 */
export type VerificationReason = string;

/** `GET /v1/console/me/onboarding`: what the signed-in user still has to do before applying. */
export interface ConsoleOnboarding {
  /** The verified phone number, `+84…`, or null. Applying for an organization needs one. */
  phoneNumber: string | null;
  phoneVerifiedAt: string | null;
  /** Organizations the user owns or has waiting for approval. */
  organizationCount: number;
  organizationLimit: number;
}

/** `POST /v1/console/me/phone/code`. */
export interface ConsolePhoneCodeRequest {
  /** A Vietnamese mobile number, `0912 345 678` or `+84 912 345 678`. */
  phoneNumber: string;
}

/** `POST /v1/console/me/phone`: the code sent to that number. */
export interface ConsolePhoneVerifyRequest {
  phoneNumber: string;
  code: string;
}

export interface ConsolePhone {
  phoneNumber: string;
  phoneVerifiedAt: string;
}

/**
 * `POST /v1/console/organizations/:id/verification/challenge`: the actions to photograph, in order,
 * one photo each. Always `neutral` (look at the camera) first, then 3 of `turn_left`, `turn_right`,
 * `eyes_closed`, `smile`. Turns are the person's own left and right. Send `token` back with the
 * photos before `expiresAt`; it works once.
 */
export interface VerificationChallenge {
  challengeId: string;
  actions: string[];
  expiresAt: string;
  token: string;
}

/** The card as the eKYC service read it. Never the full CCCD number or the address. */
export interface VerificationIdCard {
  nationalIdLast4: string | null;
  fullName: string | null;
  dateOfBirth: string | null;
  expiryDate: string | null;
  /** Where the details came from: `qr`, `mrz`, `ocr`. */
  sources: string[];
  /** Fields the QR code and the MRZ disagree on. */
  conflicts: string[];
}

export interface VerificationAttempt {
  id: string;
  outcome: VerificationOutcome;
  reasons: VerificationReason[];
  idCard: VerificationIdCard | null;
  /** Selfie against the card's portrait, cosine similarity; null when there was no face to compare. */
  faceMatchScore: number | null;
  /** Passive anti-spoofing score of the photos facing the camera, lowest; null when none. */
  liveScore: number | null;
  createdAt: string;
}

/**
 * `GET /v1/console/organizations/:id/verification`, and the answer to submitting photos. For the
 * person who applied for the organization while it waits for approval, then for its Owner.
 */
export interface OrganizationVerification {
  organizationId: string;
  /** The organization's own status: `PENDING_APPROVAL` until approved, then `ACTIVE`. */
  organizationStatus: string;
  verificationStatus: OrganizationVerificationStatus;
  verifiedAt: string | null;
  /** Failed attempts left before the organization goes to a System Admin. */
  attemptsLeft: number;
  /** The newest attempt, or null before the first. */
  latest: VerificationAttempt | null;
  /** The System Admin's reason, once they decided. */
  reviewReason: string | null;
}

/** One organization waiting for a System Admin's eKYC review (`GET /v1/platform/verifications`). */
export interface PlatformVerification {
  organizationId: string;
  organizationName: string;
  organizationSlug: string;
  organizationStatus: string;
  organizationType: 'INDIVIDUAL_HOUSEHOLD' | 'COMPANY' | null;
  legalName: string | null;
  taxId: string | null;
  representativeName: string | null;
  nationalIdLast4: string | null;
  verificationStatus: OrganizationVerificationStatus;
  applicantName: string;
  applicantEmail: string;
  /** The attempt kept for review, with its photos while they are kept. */
  attempt: VerificationAttempt;
  /** Photo names to fetch from `.../photos/:name`: `front`, `back`, `frame-0`, `frame-1`, … */
  photos: string[];
  /** Actions of the liveness check, in the order of the `frame-N` photos. */
  actions: string[];
  photosExpireAt: string | null;
  attempts: number;
}

/** `POST /v1/platform/verifications/:organizationId/approve | reject`. */
export interface VerificationReviewRequest {
  /** 1–1000 characters, shown to the applicant. */
  reason: string;
}
