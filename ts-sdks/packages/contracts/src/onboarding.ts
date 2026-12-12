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
 * (review). Core adds `not_legal_representative`: for a company, the card's name is not the legal
 * representative's, which sends it to a System Admin at once.
 */
export type VerificationReason = string;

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
  /** A company's check is of its legal representative; a household's, of its owner. */
  organizationType: 'INDIVIDUAL_HOUSEHOLD' | 'COMPANY' | null;
  /** Whether a CCCD is on file: without one, the person types it for the check. */
  nationalIdOnFile: boolean;
  /**
   * The person's verified identity, when it can verify this organization without a new check
   * (`POST …/verification/identity`): a household's whose CCCD on file is theirs, or a company's whose
   * certificate waiting for review names them. Null otherwise, and once verified.
   */
  verifiedIdentity: { fullName: string | null; nationalIdLast4: string } | null;
  /** The organization's own status: `PENDING_APPROVAL` until approved, then `ACTIVE`. */
  organizationStatus: string;
  verificationStatus: OrganizationVerificationStatus;
  verifiedAt: string | null;
  /** Failed attempts left before the organization goes to a System Admin. */
  attemptsLeft: number;
  /** The newest attempt, or null before the first. */
  latest: VerificationAttempt | null;
  /**
   * A company's business registration certificate, once uploaded: what was typed from it. A company
   * uploads it first; eKYC then checks the card against its legal representative, and a System
   * Admin confirms it. Null for a household, and before the upload.
   */
  certificate: RegistrationCertificate | null;
  /** The System Admin's reason, once they decided. */
  reviewReason: string | null;
  /**
   * Where to email documents for a System Admin to review by hand (`VERIFICATION_REVIEW_EMAIL`),
   * or null when not set.
   */
  reviewEmail: string | null;
}

/**
 * A company's business registration certificate (Giấy chứng nhận đăng ký doanh nghiệp), as typed from
 * it: `PENDING` until a System Admin decides.
 */
export interface RegistrationCertificate {
  status: 'PENDING' | 'ACCEPTED' | 'REJECTED';
  taxId: string;
  /** The legal representative, as the certificate names them. */
  representativeName: string;
  /** The last 4 digits of the legal representative's CCCD. */
  nationalIdLast4: string;
  uploadedAt: string;
  /** The System Admin's reason, once they decided. */
  reason: string | null;
}

/**
 * `POST /v1/console/organizations/:id/verification/certificate` (multipart, with the `file`): what the
 * certificate says, typed. The tax ID must be the company's.
 */
export interface CertificateSubmission {
  taxId: string;
  /** The legal representative's full name, as on the certificate. */
  representativeName: string;
  /** The legal representative's CCCD, 12 digits, as on the certificate. */
  nationalId: string;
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
  /**
   * The newest eKYC attempt, with its photos while they are kept. Null for a company whose certificate
   * named an account holder verified before: only the certificate is to review.
   */
  attempt: VerificationAttempt | null;
  /**
   * A company's certificate to confirm: that it is genuine, and says what was typed. The file is at
   * `GET /v1/platform/verifications/:organizationId/certificate`.
   */
  certificate: (RegistrationCertificate & { mimetype: string }) | null;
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
