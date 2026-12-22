/**
 * Business onboarding: the console user's phone number, the organization limit, and the eKYC check
 * of the person behind an organization (their CCCD, a liveness check and a face match).
 */
import type { LicenseTier } from './licensing.js';

/**
 * How many organizations one account may own or have waiting for approval at once, by default. Core's
 * `ORGANIZATIONS_PER_ACCOUNT` setting changes it for every account, and a System Admin can give one
 * account its own limit (`PUT /v1/platform/users/:userId/organization-limit`).
 */
export const ORGANIZATIONS_PER_ACCOUNT = 6;
/** The highest limit an account can be given, by the setting or by a System Admin. */
export const MAX_ORGANIZATIONS_PER_ACCOUNT = 50;
/**
 * Failed eKYC tries in a row before a wait (`VERIFICATION_WAIT_MINUTES`). A failed try never goes to a
 * System Admin: the person tries again, up to `VERIFICATION_ROUNDS_PER_DAY` rounds a day (decided
 * 2026-12-21). A company's certificate, and an authorized person's papers, use no try: a System Admin
 * checks them.
 */
export const VERIFICATION_ATTEMPTS = 5;
/** Minutes to wait after every `VERIFICATION_ATTEMPTS`th failed try. */
export const VERIFICATION_WAIT_MINUTES = 30;
/**
 * Rounds of `VERIFICATION_ATTEMPTS` failed tries in any 24 hours. After the last, the next try is 24
 * hours after the first of them: a stolen CCCD can't be tried against faces without end.
 */
export const VERIFICATION_ROUNDS_PER_DAY = 3;
/**
 * The reason Core adds to a passing attempt whose tax ID or CCCD another account's approved or
 * verified organization holds: the attempt is kept and goes to a System Admin instead of verifying.
 */
export const CLAIM_CONFLICT_REASON = 'claim_conflict';
/**
 * Days the photos of a passed eKYC check are kept, for the System Admin deciding the application:
 * the CCCD's two sides and a face photo per liveness action. They stay that long whatever the decision.
 */
export const VERIFICATION_EVIDENCE_RETENTION_DAYS = 30;
/**
 * Days a business registration certificate's file is kept after it was decided (a replaced one goes at
 * once). What was read from it stays: the decision rests on it.
 */
export const CERTIFICATE_FILE_RETENTION_DAYS = 30;
/** Days an eKYC attempt keeps the date of birth read from the card: enough for any review. */
export const VERIFICATION_DETAILS_RETENTION_DAYS = 30;

/**
 * What a person agrees to, separately, before OctaP processes their identity data:
 * - `BIOMETRIC_CHECK`: comparing their face with their CCCD's portrait and checking they are live
 *   (required for eKYC);
 * - `REVIEW_PHOTOS`: keeping the photos of a passed check (the CCCD's two sides and the face photos),
 *   encrypted, for `VERIFICATION_EVIDENCE_RETENTION_DAYS` days, for the System Admin who decides the
 *   application (required for eKYC since 2026-12-21; a failed try's photos are never kept);
 * - `CERTIFICATE`: keeping a company's business registration certificate and the legal representative's
 *   CCCD, for a System Admin to check (nothing reads it automatically since 2026-12-21); for someone a
 *   legal representative authorized, also keeping the authorization letter and that representative's
 *   CCCD photos (required for a company). The files go `CERTIFICATE_FILE_RETENTION_DAYS` after the
 *   decision.
 * Withdrawing one deletes what it covered.
 */
export type IdentityConsentPurpose = 'BIOMETRIC_CHECK' | 'REVIEW_PHOTOS' | 'CERTIFICATE';
/** The version of the consent wording; a consent to an older one must be given again. */
export const IDENTITY_CONSENT_VERSION = '2026-12-21';

/** One purpose's consent in force: given, to which wording, when. */
export interface IdentityConsent {
  version: string;
  givenAt: string;
}

/** `PUT /v1/console/organizations/:id/verification/consents`: give (`true`) or withdraw (`false`). */
export interface IdentityConsentInput {
  /** Must be `IDENTITY_CONSENT_VERSION`: the wording the person saw. */
  version: string;
  BIOMETRIC_CHECK?: boolean;
  REVIEW_PHOTOS?: boolean;
  CERTIFICATE?: boolean;
}

/**
 * Whether OctaP checked who is behind the organization. `NOT_VERIFIED` until eKYC passes;
 * `IN_REVIEW` while a System Admin looks at an unsure or repeatedly failed check; `VERIFIED` once
 * eKYC passed or the System Admin accepted it; `REJECTED` when the System Admin refused it.
 */
export type OrganizationVerificationStatus = 'NOT_VERIFIED' | 'IN_REVIEW' | 'VERIFIED' | 'REJECTED';

/**
 * The 403 `code` of a console request to an active organization that isn't `VERIFIED` yet: it
 * existed before eKYC, or its identity changed. Only its own verification (`…/verification…`) and
 * reading the organization still work, so its Owner can verify it; nothing was changed. The
 * business's API keys, its customers and the member portal are not affected.
 */
export const VERIFICATION_REQUIRED = 'VERIFICATION_REQUIRED';

/** The 403 body of a console request refused until the organization is verified. */
export interface VerificationRequiredError {
  statusCode: 403;
  error: 'Forbidden';
  code: typeof VERIFICATION_REQUIRED;
  message: string;
  verificationStatus: OrganizationVerificationStatus;
}

/** One eKYC attempt's outcome, as the eKYC service decided it. */
export type VerificationOutcome = 'PASSED' | 'REVIEW' | 'FAILED';

/**
 * Why an attempt did not pass, from the eKYC service: `challenge_invalid`, `challenge_expired`,
 * `frames_mismatch`, `no_face`, `multiple_faces`, `action_not_performed`,
 * `different_person_in_frames`, `spoof_suspected`, `face_mismatch`, `national_id_mismatch`
 * (failed), and `face_match_uncertain`, `portrait_not_found`, `id_unreadable`,
 * `id_read_by_ocr_only`, `id_sources_disagree`, `id_expired`, `name_mismatch`, `name_unreadable`
 * (review). Attempts before 2026-12-21 may also carry a certificate check's reasons
 * (`CERTIFICATE_CHECK_REASONS`).
 */
export type VerificationReason = string;

/**
 * Why a company's business registration certificate did not verify it, when OCR checked certificates
 * (before 2026-12-21; a System Admin checks every certificate now). Kept on those attempts, outcome
 * `FAILED`:
 * - `certificate_unreadable`: not a business registration certificate, or its details can't be read;
 * - `tax_id_mismatch`: it is another company's (the tax ID differs);
 * - `not_legal_representative`: the legal representative it names is not the person verifying (CCCD or
 *   name differs from their eKYC). Someone the representative authorized emails the letter instead.
 */
export const CERTIFICATE_CHECK_REASONS = [
  'certificate_unreadable',
  'tax_id_mismatch',
  'not_legal_representative',
] as const;
export type CertificateCheckReason = (typeof CERTIFICATE_CHECK_REASONS)[number];

/** `GET /v1/console/me/onboarding`: what the signed-in user still has to do before applying. */
export interface ConsoleOnboarding {
  /** Given and family name the person typed; null until they did. Applying needs both. */
  firstName: string | null;
  lastName: string | null;
  /** The verified phone number, `+84…`, or null. Applying for an organization needs one. */
  phoneNumber: string | null;
  phoneVerifiedAt: string | null;
  /**
   * The person's identity, once eKYC proved it for one of their organizations: the name read from the
   * card and the CCCD's last 4. Their later organizations are verified with it, without eKYC again.
   */
  verifiedIdentity: { fullName: string | null; nationalIdLast4: string } | null;
  /** Organizations the user owns or has waiting for approval. */
  organizationCount: number;
  organizationLimit: number;
}

/** `PUT /v1/console/me/profile`: the person's own name, 1 to 80 characters each. */
export interface ConsoleProfileInput {
  firstName: string;
  lastName: string;
}

export interface ConsoleProfile {
  firstName: string;
  lastName: string;
  /** `lastName firstName`, the Vietnamese order. */
  fullName: string;
}

/**
 * `GET /v1/console/tax-ids/:taxId`: a company as the national tax register lists it (through
 * VietQR's public lookup). 404 when the register has no such tax ID; 503 when it can't be reached.
 */
export interface RegisteredBusiness {
  taxId: string;
  name: string;
  internationalName: string | null;
  shortName: string | null;
  address: string | null;
  /** The tax office's own words for its state, e.g. `NNT đang hoạt động`. */
  status: string | null;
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
 * one photo each. Always `neutral` (look at the camera) first, then `turn_left`, `turn_right` and
 * `smile` in a random order (`eyes_closed` is no longer asked). Turns are the person's own left and
 * right. Send `token` back with the photos before `expiresAt`; it works once.
 */
export interface VerificationChallenge {
  challengeId: string;
  actions: string[];
  expiresAt: string;
  token: string;
}

/**
 * The CCCD photos read alone, before the liveness check (`POST .../verification/card-check`), so photos
 * that would send the attempt to review are taken again first. Uses no try and keeps nothing.
 * `readable` false: `issues` lists the card's own reasons (`id_unreadable`, `id_read_by_ocr_only`,
 * `id_sources_disagree`, `id_expired`, `portrait_not_found`), then, unless it expired, hints why:
 * `blurry`, `glare` (a reflection), `rotated` (taken sideways).
 */
export interface VerificationCardCheck {
  readable: boolean;
  issues: string[];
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
  /** A company's check is of its legal representative; a household's, of its owner. */
  organizationType: 'INDIVIDUAL_HOUSEHOLD' | 'COMPANY' | null;
  /** Whether a CCCD is on file: without one, the person types it for the check. */
  nationalIdOnFile: boolean;
  /**
   * The person's identity, proven by eKYC, while the organization is `NOT_VERIFIED`. For a household
   * whose CCCD on file is theirs (or none is), it verifies it without a new check
   * (`POST …/verification/identity`). For a company it means the next step is the certificate
   * (`POST …/verification/certificate`); without it, the person does eKYC with their own CCCD first.
   * Null otherwise.
   */
  verifiedIdentity: { fullName: string | null; nationalIdLast4: string } | null;
  /** The organization's own status: `PENDING_APPROVAL` until approved, then `ACTIVE`. */
  organizationStatus: string;
  verificationStatus: OrganizationVerificationStatus;
  verifiedAt: string | null;
  /**
   * When the next try may start, after `VERIFICATION_ATTEMPTS` failed tries in a row
   * (`VERIFICATION_WAIT_MINUTES`) or `VERIFICATION_ROUNDS_PER_DAY` rounds in 24 hours; null when a try
   * may start now. How many tries are left is not shown.
   */
  retryAt: string | null;
  /** The newest attempt, or null before the first. */
  latest: VerificationAttempt | null;
  /**
   * A company's business registration certificate in force: what was read from it. The person verifies
   * their identity with eKYC first, then uploads it; it verifies the company when it names them as the
   * legal representative. Null for a household, and before one verified it.
   */
  certificate: RegistrationCertificate | null;
  /**
   * The System Admin's reason, once they verified it. Null when rejected: the applicant is told in
   * general words, and the reason stays with System Admins.
   */
  reviewReason: string | null;
  /**
   * A company's papers sent by someone a legal representative authorized
   * (`POST …/verification/authorization`): the newest set, while waiting for a System Admin, once
   * accepted, or rejected (with the reason: send corrected papers). Null when none were sent.
   */
  authorization: AuthorizationPapers | null;
  /** The consents in force for this organization, by purpose; null when not given (or withdrawn). */
  consents: {
    BIOMETRIC_CHECK: IdentityConsent | null;
    REVIEW_PHOTOS: IdentityConsent | null;
    CERTIFICATE: IdentityConsent | null;
  };
}

/**
 * A company's business registration certificate (Giấy chứng nhận đăng ký doanh nghiệp), as sent: `PENDING`
 * while a System Admin checks it (the organization `IN_REVIEW`), `ACCEPTED` once they verified the
 * company with it, `REJECTED` when they sent it back (with `reason`): a corrected one can be sent.
 */
export interface RegistrationCertificate {
  status: 'PENDING' | 'ACCEPTED' | 'REJECTED';
  /** The company's tax ID, as applied with. */
  taxId: string;
  /**
   * The legal representative: the person who sent it, as eKYC read their card, or as an authorized
   * person typed them.
   */
  representativeName: string;
  /** The last 4 digits of the legal representative's CCCD. */
  nationalIdLast4: string;
  uploadedAt: string;
  /** The System Admin's reason, once they decided. */
  reason: string | null;
}

/**
 * A company's papers from someone its legal representative authorized, for a System Admin to check by
 * hand: the business registration certificate, the authorization letter the representative signed
 * (naming the person sending them), and both sides of that representative's CCCD. The person sending
 * them has verified their own identity by eKYC first. Accepting verifies the company with the
 * representative on file; rejecting returns it to `NOT_VERIFIED` with the reason, to send again.
 */
export interface AuthorizationPapers {
  status: 'PENDING' | 'ACCEPTED' | 'REJECTED';
  /** The legal representative who signed the letter, as typed. */
  representativeName: string;
  /** The last 4 digits of that representative's CCCD, as typed. */
  representativeNationalIdLast4: string;
  sentAt: string;
  /** The System Admin's reason, once they decided. */
  reason: string | null;
}

/** A file of an authorization: `GET /v1/platform/verifications/:organizationId/papers/:name`. */
export type AuthorizationPaperName = 'letter' | 'representative-front' | 'representative-back';

/** `POST /v1/console/organizations/:id/verification/authorization`: the typed fields; the files are multipart. */
export interface AuthorizationPapersRequest {
  /** The legal representative who signed the letter, as on their CCCD. */
  representativeName: string;
  /** Their CCCD number, 12 digits. */
  representativeNationalId: string;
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
  /**
   * What another account's approved or verified organization holds of this one's: its tax ID or its
   * CCCD on file. Approving it is refused while it does; null when nothing clashes.
   */
  claimConflict: 'TAX_ID' | 'NATIONAL_ID' | null;
  applicantName: string;
  applicantEmail: string;
  /**
   * The organization's newest eKYC attempt. Null for a company sent by a person verified for another of
   * their organizations: `photos` are then from that check.
   */
  attempt: VerificationAttempt | null;
  /**
   * A company's certificate to confirm: that it is genuine, and says what was typed. The file is at
   * `GET /v1/platform/verifications/:organizationId/certificate`.
   */
  certificate:
    | (RegistrationCertificate & {
        mimetype: string;
        /** When its file goes (`CERTIFICATE_FILE_RETENTION_DAYS` after the decision); null before one. */
        fileExpiresAt: string | null;
        /** When its file was deleted (retention, or consent withdrawn); what was typed stays. */
        fileDeletedAt: string | null;
      })
    | null;
  /**
   * The papers of someone a legal representative authorized, when the newest certificate came with them:
   * the certificate is `certificate` above; the letter and the representative's CCCD are at
   * `.../papers/:name`. Null otherwise.
   */
  authorization:
    | (AuthorizationPapers & {
        /** The papers kept, in order: `letter`, `representative-front`, `representative-back`. */
        files: { name: AuthorizationPaperName; mimetype: string }[];
        /** When the files were deleted (with the certificate's); what was typed stays. */
        filesDeletedAt: string | null;
        /** The person who sent them, as eKYC proved: the letter must name them. */
        authorizedPerson: { fullName: string | null; nationalIdLast4: string | null };
        /** What OCR read from the certificate, on papers sent before 2026-12-21; null on newer ones. */
        certificateRead: {
          taxId: string | null;
          companyName: string | null;
          representatives: { fullName: string; nationalIdLast4: string | null }[];
        } | null;
      })
    | null;
  /**
   * Photo names to fetch from `.../photos/:name`, kept from the newest passed check (for a company, the
   * person's who sent the certificate, wherever they passed it): `front`, `back`,
   * `frame-0`, `frame-1`, … (one face photo per liveness action). Empty when none is kept: a failed try's
   * photos never are, and kept ones go after `VERIFICATION_EVIDENCE_RETENTION_DAYS`.
   */
  photos: string[];
  /** Actions of the liveness check the photos come from, in the order of the `frame-N` photos. */
  actions: string[];
  photosExpireAt: string | null;
  attempts: number;
}

/**
 * `GET /v1/platform/verifications/:organizationId/national-id`: the full CCCD on file, for a System
 * Admin deciding the organization's application. Each look is in the organization's audit log.
 */
export interface PlatformNationalId {
  nationalId: string;
}

/**
 * `GET /v1/platform/verifications/:organizationId`: one organization's identity check (eKYC, and
 * eKYB for a company), whatever its state, for a System Admin reviewing its request.
 */
export interface PlatformVerificationDetail {
  organizationId: string;
  verificationStatus: OrganizationVerificationStatus;
  verifiedAt: string | null;
  /** The latest check as Identity checks shows it; null before any attempt or certificate. */
  check: PlatformVerification | null;
  /** Every eKYC attempt, newest first (up to 20). */
  history: VerificationAttempt[];
  /** System Admins' decisions on it, newest first. */
  reviews: { approved: boolean; reason: string; reviewerEmail: string | null; decidedAt: string }[];
}

/** `POST /v1/platform/verifications/:organizationId/approve | reject`. */
export interface VerificationReviewRequest {
  /** 1–1000 characters, shown to the applicant. */
  reason: string;
}

/** A page of the setup wizard the console reports reaching (`POST /v1/console/me/onboarding/steps`). */
export type OnboardingWizardStep = 'TYPE' | 'DETAILS' | 'REVIEW' | 'VERIFY';
export interface OnboardingStepInput {
  step: OnboardingWizardStep;
  /** The organization being verified, for `VERIFY`. */
  organizationId?: string;
}

/** The steps of business onboarding in order, from signing in to a verified organization. */
export type OnboardingFunnelStep =
  | 'SIGNED_IN'
  | 'PHONE_CODE_SENT'
  | 'PHONE_VERIFIED'
  | 'WIZARD_TYPE'
  | 'WIZARD_DETAILS'
  | 'DETAILS_PASSED'
  | 'WIZARD_REVIEW'
  | 'APPLIED'
  | 'VERIFY_OPENED'
  | 'EKYC_STARTED'
  | 'EKYC_ATTEMPTED'
  | 'EKYC_PASSED'
  | 'VERIFIED';
export const ONBOARDING_FUNNEL_STEPS: readonly OnboardingFunnelStep[] = [
  'SIGNED_IN',
  'PHONE_CODE_SENT',
  'PHONE_VERIFIED',
  'WIZARD_TYPE',
  'WIZARD_DETAILS',
  'DETAILS_PASSED',
  'WIZARD_REVIEW',
  'APPLIED',
  'VERIFY_OPENED',
  'EKYC_STARTED',
  'EKYC_ATTEMPTED',
  'EKYC_PASSED',
  'VERIFIED',
];

export interface OnboardingCount {
  /** A short code: a check's refusal (`tax_id_taken`) or an eKYC reason (`face_mismatch`). */
  reason: string;
  count: number;
}

/**
 * The System Admin's onboarding monitor (`GET /v1/platform/onboarding/metrics?days=`): where people
 * who signed in during the period stopped, and how eKYC, the certificates and the review queue did.
 */
export interface PlatformOnboardingMetrics {
  since: string;
  until: string;
  /**
   * The accounts that signed in during the period, and how many of them reached each step since
   * (a later step counts as reaching every earlier one). Accounts made before the wizard reported
   * its pages count from what they did.
   */
  funnel: { step: OnboardingFunnelStep; accounts: number }[];
  /** Why the details-step check refused, in the period. */
  detailsRefusals: OnboardingCount[];
  ekyc: {
    /** Liveness challenges issued: the camera opened. */
    started: number;
    attempts: number;
    passed: number;
    review: number;
    failed: number;
    /** The share of people whose first attempt for an organization passed, 0 to 1. */
    firstTryPassRate: number | null;
    /** How many attempts a pass took, on average. */
    averageAttemptsToPass: number | null;
    /** Why attempts did not pass. */
    reasons: OnboardingCount[];
    /** Average face match and liveness scores (0 to 1) by outcome. */
    scores: { outcome: 'PASSED' | 'REVIEW' | 'FAILED'; faceMatch: number | null; liveness: number | null }[];
    /** Calls to the eKYC service: how many failed, and how long they took. */
    service: { calls: number; errors: number; averageMs: number | null; p95Ms: number | null };
  };
  reviews: {
    /** Organizations waiting for a System Admin now, whatever the period. */
    waiting: number;
    oldestWaitingSince: string | null;
    approved: number;
    rejected: number;
    /** From the attempt or certificate to the decision, on average. */
    averageHoursToDecision: number | null;
  };
  /** Business registration certificates sent in the period, by what became of them. */
  certificates: { pending: number; accepted: number; rejected: number; replaced: number };
  /** Day by day in the period (UTC). */
  daily: { day: string; signedIn: number; applied: number; ekycPassed: number; ekycFailed: number }[];
  /** Accounts from the period that stopped before a verified organization, most recent first (50). */
  stuck: {
    userId: string;
    email: string;
    name: string;
    lastStep: OnboardingFunnelStep;
    since: string;
  }[];
}

/** `GET /v1/platform/users?email=`: one account, as a System Admin sets its organization limit. */
export interface PlatformAccountQuery {
  /** The account's Google email, any case. */
  email: string;
}

/** One account's organization limit: what it holds, the limit it has and why. */
export interface PlatformAccountLimit {
  userId: string;
  email: string;
  fullName: string;
  /** Organizations it owns or has waiting for approval. */
  organizationCount: number;
  /** The limit that applies: its own, or the default. */
  organizationLimit: number;
  /** Its own limit, set by a System Admin; null when it has the default. */
  customLimit: number | null;
  /** Every account's limit, from Core's `ORGANIZATIONS_PER_ACCOUNT` setting (6 unless set). */
  defaultLimit: number;
  /** Changes to its own limit, newest first (20). */
  history: {
    /** null: the default. */
    from: number | null;
    to: number | null;
    reason: string;
    changedBy: string | null;
    changedAt: string;
  }[];
}

/** `PUT /v1/platform/users/:userId/organization-limit`. */
export interface PlatformAccountLimitInput {
  /** 1–50, at least what the account holds now; null gives it the default again. */
  limit: number | null;
  /** Why, kept with the change (1–1000 characters). */
  reason: string;
}

export interface PlatformOnboardingMetricsQuery {
  /** The last N days, 1–90; default 30. */
  days?: number;
}

/** One open or resolved alert about a System Admin's looks at identity files. */
export interface IdentityDataAlert {
  id: string;
  kind: 'MANY_READS' | 'READ_OUTSIDE_REVIEW';
  organizationId: string | null;
  organizationName: string | null;
  actorEmail: string | null;
  /** `MANY_READS`: `{ reads, minutes }`; `READ_OUTSIDE_REVIEW`: `{ file, verificationStatus }`. */
  detail: Record<string, unknown>;
  createdAt: string;
  resolvedAt: string | null;
  resolvedByEmail: string | null;
  resolution: string | null;
}

/** `POST /v1/platform/identity-alerts/:id/resolve`. */
export interface IdentityDataAlertResolution {
  /** What was found (1–1000 characters). */
  resolution: string;
}

/** `GET /v1/platform/identity-access`: who looked at which identity files. */
export interface IdentityAccessQuery {
  /** The last N days, 1–90; default 30. */
  days?: number;
}

export interface IdentityAccessReport {
  from: string;
  to: string;
  /** Looks by System Admin, most first. `photos` counts eKYC photos and full CCCDs. */
  byActor: { actorEmail: string | null; photos: number; certificates: number; organizations: number }[];
  /** Every look, newest first (500). */
  reads: {
    at: string;
    actorEmail: string | null;
    organizationId: string;
    organizationName: string | null;
    /** `national_id`: the full CCCD on file (`GET …/national-id`). */
    file: 'photo' | 'certificate' | 'national_id';
    /** The photo's name (`front`, `back`, `frame-N`); null for a certificate or a CCCD. */
    name: string | null;
  }[];
  openAlerts: IdentityDataAlert[];
  /** Resolved in the period, newest first. */
  resolvedAlerts: IdentityDataAlert[];
  /** Identity files past their retention still stored (should be 0). */
  overdue: { photos: number; certificates: number };
}

/**
 * The 409 `code` of an invitation accepted by an account with no verified phone number: verify one
 * (`POST /v1/console/me/phone/code`, then `POST /v1/console/me/phone`), then accept again. The
 * invitation stays pending and nothing was changed. Every team member is tied to a phone number;
 * only an organization's first Owner also passes eKYC.
 */
export const PHONE_REQUIRED = 'PHONE_REQUIRED';

/** The 409 body of an invitation accepted without a verified phone number. */
export interface PhoneRequiredError {
  statusCode: 409;
  error: 'Conflict';
  code: typeof PHONE_REQUIRED;
  message: string;
}

/**
 * What an account's notifications tell, newest first (`GET /v1/console/me/notifications`): its own
 * applications, identity checks and documents, and the state of the organizations it belongs to.
 */
export const ACCOUNT_NOTIFICATION_KINDS = [
  'APPLICATION_SENT',
  'APPLICATION_APPROVED',
  /** Told in general words: the System Admin's reason stays with OctaP. */
  'APPLICATION_REJECTED',
  'APPLICATION_CANCELLED',
  'IDENTITY_PASSED',
  /** A failed or unsure eKYC try. */
  'IDENTITY_FAILED',
  'CERTIFICATE_SENT',
  'AUTHORIZATION_SENT',
  /** A System Admin sent the certificate (and papers) back, with what to correct (`reason`). */
  'DOCUMENTS_RETURNED',
  'ORGANIZATION_VERIFIED',
  'ORGANIZATION_SUSPENSION_SCHEDULED',
  'ORGANIZATION_SUSPENDED',
  'ORGANIZATION_SUSPENSION_CANCELLED',
  'ORGANIZATION_REINSTATED',
  'ORGANIZATION_CLOSURE_SCHEDULED',
  'ORGANIZATION_CLOSURE_CANCELLED',
  'ORGANIZATION_CLOSED',
] as const;
export type AccountNotificationKind = (typeof ACCOUNT_NOTIFICATION_KINDS)[number];

/** One notification of the signed-in account. */
export interface AccountNotification {
  /** Stable: the same event keeps its id. */
  id: string;
  kind: AccountNotificationKind;
  organizationId: string;
  organizationName: string;
  /** The organization's slug, while the account can open it; null otherwise. */
  organizationSlug: string | null;
  occurredAt: string;
  /** Only on `DOCUMENTS_RETURNED`: what to correct. Null otherwise. */
  reason: string | null;
}

/** `GET /v1/console/me/notifications`: the newest 50, and how many arrived since the account last read. */
export interface AccountNotifications {
  items: AccountNotification[];
  unreadCount: number;
  /** When the account last marked them read (`POST /v1/console/me/notifications/read`), or null. */
  readAt: string | null;
}

/**
 * What the console's "Get started" strip lists, in its order: the points rules, an API key, a webhook
 * endpoint, membership levels, a voucher, a campaign, a second person in the team, a sign-in origin.
 * Each is optional; none waits for another.
 */
export const CONSOLE_SETUP_ITEMS = [
  'pointsRules',
  'apiKey',
  'webhook',
  'membershipLevels',
  'voucher',
  'campaign',
  'team',
  'signInOrigin',
] as const;
export type ConsoleSetupItemKey = (typeof CONSOLE_SETUP_ITEMS)[number];

export interface ConsoleSetupItem {
  key: ConsoleSetupItemKey;
  /**
   * The organization has ever had one: a key or an endpoint still counts once revoked or disabled.
   * The points rules count once the program is live; the team once someone besides the founder is in it.
   */
  done: boolean;
  /** The license in force includes it. Always true without a license: Core limits nothing then. */
  included: boolean;
  /** When it isn't included: the lowest plan on sale that includes it, for "Choose a plan". */
  upgradeTo: LicenseTier | null;
}

/**
 * `GET /v1/console/organizations/{organizationId}/setup`: what the organization has set up so far,
 * for its Owner and Business Developers. Read-only.
 */
export interface ConsoleSetupSummary {
  items: ConsoleSetupItem[];
}
