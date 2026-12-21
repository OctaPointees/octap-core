import type { ProgramTerms } from './organizations.js';
import type { ApiKeyBlockReason } from './reasons.js';
import type { CreateVoucherRequest, UpdateVoucherRequest, VoucherDto } from './rewards.js';
import type { OrganizationPersona } from './system-users.js';
import type { OrganizationVerificationStatus } from './onboarding.js';

export type OrganizationType = 'INDIVIDUAL_HOUSEHOLD' | 'COMPANY';
/**
 * `PATCH /v1/console/organizations/:id/profile`: display details, applied immediately. Send at least
 * one field. Legal details (legal name, tax ID, representative, CCCD, type) change only through an
 * `UPDATE_IDENTITY` change request; a legal field sent here must equal the stored value, else 400.
 */
export interface OrganizationProfileInput {
  /** 2–160 characters. */
  name?: string;
  /** An `https:` URL of up to 2048 characters, or `null` to remove the logo. */
  logoUrl?: string | null;
  /** The business's terms of use: an `https:` URL of up to 2048 characters. */
  termsUrl?: string;
  /** What the business does: 1 to 1000 characters. It can be changed, not removed. */
  description?: string;
  /** The business's website: an `https:` URL of up to 2048 characters. It can be changed, not removed. */
  website?: string;
}
/** The legal details an organization is registered with. */
export interface OrganizationIdentityInput {
  legalName?: string;
  taxId?: string;
  representativeName?: string;
  /** CCCD, 12 digits, write-only: responses only ever return its last four digits. */
  nationalId?: string;
}
export interface OrganizationApplicationInput extends OrganizationIdentityInput {
  name: string;
  slug: string;
  organizationType: OrganizationType;
  /** The business's terms of use: an `https:` URL of up to 2048 characters. Required. */
  termsUrl: string;
  /** What the business does: 1 to 1000 characters. Required. */
  description: string;
  /**
   * The business's website: an `https:` URL of up to 2048 characters. Required. It and the terms page
   * must open with content, the terms on the website's domain.
   *
   * Household: `nationalId` (the owner's CCCD, unless their identity is verified already: then it is
   * theirs) and `representativeName` are required. Company: `taxId` only. Its name and address are the
   * national register's (`GET /v1/console/tax-ids/:taxId` shows them), never typed: a `legalName` sent
   * is ignored, a tax ID the register lacks or lists as not operating is refused, and the register out
   * of reach is a 503. Its legal representative is the account holder, named by their certificate.
   */
  website: string;
  /** Ignored when sent: a company's registered address, which Core takes from the national register. */
  address?: string;
}
/**
 * `POST /v1/console/organization-requests`: the request, and the organization it created. Also
 * `PUT /v1/console/organization-requests/:id`'s answer: the same request and organization, changed.
 */
export interface OrganizationApplicationCreated {
  id: string;
  organizationId: string;
  /**
   * `VERIFIED` when the account holder's identity was verified by eKYC before: the organization is
   * approved at once. `NOT_VERIFIED` otherwise: it waits for its eKYC check.
   */
  verificationStatus: 'NOT_VERIFIED' | 'VERIFIED';
}
/**
 * `POST /v1/console/organization-requests/:id/withdraw`: the applicant withdrew their waiting
 * application. Its organization is archived, its slug and its place under the limit free again; its
 * failed eKYC tries still count for the person.
 */
export interface OrganizationApplicationWithdrawn {
  id: string;
  organizationId: string;
  status: 'CANCELLED';
}
/**
 * `POST /v1/console/organization-requests/check`: the application form's details step. The website and
 * terms of use page, both required, and the tax ID (company) or CCCD (household) when given: no
 * other account may have them. Both must
 * be public `https:` pages with content, the terms on the website's domain.
 */
export interface ApplicationCheckInput {
  website: string;
  termsUrl: string;
  /** A company's tax ID. */
  taxId?: string;
  /** A household owner's CCCD, 12 digits. */
  nationalId?: string;
}
export interface ApplicationCheck {
  ok: true;
}
export interface OrganizationApplication {
  id: string;
  organizationId: string;
  name: string;
  slug: string;
  status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'CANCELLED';
  /**
   * The System Admin's reason. Only System Admins read it: the applicant's own list gives null for a
   * rejected application, which they are told was rejected in general words.
   */
  reason: string | null;
  createdAt: string;
  applicantEmail: string;
  initialOwnerName?: string | null;
  initialOwnerEmail?: string | null;
  organizationType: OrganizationType | null;
  legalName: string | null;
  taxId: string | null;
  representativeName: string | null;
  nationalIdLast4: string | null;
  termsUrl: string | null;
  description: string | null;
  address: string | null;
  website: string | null;
  /** The eKYC check of the applicant: once `VERIFIED` (or `IN_REVIEW`) the application waits for a System Admin. */
  verificationStatus: OrganizationVerificationStatus;
  /**
   * Only in the applicant's own list: whether they may still change it
   * (`PUT /v1/console/organization-requests/:id`): waiting, and no eKYC try passed nor certificate sent.
   */
  editable?: boolean;
  /**
   * Only in a System Admin's list: earlier applications of the same person (CCCD) or with the same tax
   * ID that a System Admin rejected, newest first. Empty when none was rejected.
   */
  priorRejections?: PriorRejection[];
}
/**
 * An earlier application a System Admin rejected that shares the tax ID of the one read, or the person
 * (`NATIONAL_ID`): a household's CCCD on file or the applicant's own verified CCCD, on either side, so a
 * person refused for one company is found behind another tax ID. Compared by lookup, never decrypted
 * (`GET /v1/platform/organization-requests`).
 */
export interface PriorRejection {
  /** The rejected application's request id. */
  requestId: string;
  organizationId: string;
  organizationName: string;
  rejectedAt: string | null;
  /** The System Admin's reason. */
  reason: string | null;
  matchedBy: Array<'NATIONAL_ID' | 'TAX_ID'>;
}
export interface ConsoleOrganization {
  id: string;
  name: string;
  slug: string;
  legalName: string | null;
  taxId: string | null;
  status: string;
  persona: OrganizationPersona;
  organizationType: OrganizationType | null;
  representativeName: string | null;
  logoUrl: string | null;
  termsUrl: string | null;
  description: string | null;
  address: string | null;
  website: string | null;
  /** Business Developers' vouchers need an Owner's approval before they go live. */
  voucherApprovalRequired: boolean;
  /** IANA time zone its days start in, e.g. `Asia/Ho_Chi_Minh`. */
  timeZone: string;
  /** ISO 4217 code of its purchase amounts, e.g. `VND`. */
  currency: string;
  /** Returned only to Business Owners. Never the full CCCD. */
  nationalIdLast4?: string | null;
  /** Whether OctaP checked who is behind the organization (eKYC). */
  verificationStatus: OrganizationVerificationStatus;
  /** The loyalty program's current terms; null until a `PROVISION_PROGRAM` request is approved and run. */
  program: ProgramTerms | null;
}
export interface ConsoleStaff {
  id: string;
  fullName: string;
  email: string;
  persona: OrganizationPersona;
  status: string;
  /**
   * The Owner who created the organization. Only they change another Owner's access (demote, suspend,
   * restore), and nobody changes theirs.
   */
  founder: boolean;
}
/**
 * Where the invitation email is: `SENDING` until the SMTP server took it (retried for about 2.5
 * hours), `SENT`, or `FAILED` after the last try. Null when Core sends no email (not set up here):
 * the Owner shares the link.
 */
export type InvitationEmailDelivery = 'SENDING' | 'SENT' | 'FAILED';

/** An invitation to join as a Business Developer, or as an Owner (Khánh, 2026-12-20). */
export interface ConsoleInvitation {
  id: string;
  email: string;
  persona: 'BUSINESS_OWNER' | 'BUSINESS_DEVELOPER';
  status: 'PENDING' | 'ACCEPTED' | 'REVOKED' | 'EXPIRED';
  expiresAt: string;
  emailDelivery: InvitationEmailDelivery | null;
}
/**
 * A new invitation, or a pending one sent again (`POST …/invitations/:id/resend`), with its link's
 * one-time `token`: shown once, never stored in plain. Core emails the link when email is set up,
 * trying for up to 3 seconds before it answers; `emailDelivery` says how far it got.
 */
export interface CreatedConsoleInvitation extends ConsoleInvitation {
  token: string;
}
/** An organization's API key as the console lists it: never the raw key or its hash. */
export interface ConsoleCredential {
  id: string;
  name: string;
  keyPrefix: string;
  scopes: string[];
  status: string;
  /** `SANDBOX` keys never touch real points or the chain (OCT-297). Fixed at issue. */
  environment: ApiCredentialEnvironment;
  createdAt: string;
  /** Approximate: recorded after each authenticated request, not inside it. */
  lastUsedAt: string | null;
  /**
   * Set while OctaP has blocked the key: every call with it is a 403 `API_KEY_BLOCKED` until OctaP
   * unblocks it. `reasonCode` only when the organization can act on it (`API_KEY_BLOCK_REASONS_SHOWN`),
   * null otherwise. Revoking it still works.
   */
  blocked: { at: string; reasonCode: ApiKeyBlockReason | null } | null;
}
/**
 * `LIVE` keys (`octap_live_…`) move real points on-chain. `SANDBOX` keys (`octap_test_…`) earn and
 * redeem against a separate sandbox ledger: same validation and response shapes, no chain, no real
 * balance, no webhooks. A sandbox key may only call the routes that support sandbox; any other
 * write is a 403 with `code: "SANDBOX_NOT_SUPPORTED"`.
 */
export type ApiCredentialEnvironment = 'LIVE' | 'SANDBOX';
/** Returned once, when the key is created: store `rawKey` now, it cannot be read again. */
export interface CreatedConsoleCredential extends ConsoleCredential {
  rawKey: string;
}
export interface ConsoleCredentialInput {
  /** 1–100 characters. */
  name: string;
  /**
   * `read` (the default) grants `['read']`; `write` grants `['read', 'write']` and only the Owner may
   * ask for it. A Business Developer revokes and renames read keys only. Sandbox keys are the
   * exception: they cannot change anything real, so a Business Developer may create and manage a
   * sandbox `write` key.
   */
  scope?: 'read' | 'write';
  /** `LIVE` by default. */
  environment?: ApiCredentialEnvironment;
}
export interface ConsoleCredentialPatch {
  /** 1–100 characters. */
  name: string;
}
export interface ConsoleGoogleLoginInput {
  /** Google ID token from the console sign-in. */
  idToken: string;
}
/**
 * One change an Owner makes to another team member: `status` suspends or restores them, `persona`
 * makes them an Owner or a Business Developer. Send exactly one. Any Owner manages Business
 * Developers and makes them Owners; only the founder (`ConsoleStaff.founder`) changes another Owner,
 * and nobody changes the founder or themselves.
 */
export interface ConsoleStaffAccessPatch {
  status?: 'ACTIVE' | 'SUSPENDED';
  persona?: 'BUSINESS_OWNER' | 'BUSINESS_DEVELOPER';
}
export interface ConsoleInvitationInput {
  /** @format email */
  email: string;
  /**
   * The role the invitee joins with; Business Developer when left out. Inviting an Owner needs a
   * code from the inviting Owner's sign-in email, as making someone an Owner does, and is never
   * done through an AI app. Every invitee verifies a phone number; only the first Owner passes eKYC.
   */
  persona?: 'BUSINESS_OWNER' | 'BUSINESS_DEVELOPER';
}

/** `PATCH /v1/console/organizations/:id/settings`, Owner only. Send one field or more. */
export interface OrganizationSettingsInput {
  /**
   * When on, a Business Developer submits a voucher for approval instead of activating it, and an
   * API key asking for `ACTIVE` puts it in `PENDING_APPROVAL`. Owners never need approval. Turning
   * it off leaves vouchers already waiting as they are.
   */
  voucherApprovalRequired?: boolean;
  /** An IANA time zone, e.g. `Asia/Ho_Chi_Minh`. */
  timeZone?: string;
  /** An ISO 4217 currency code, e.g. `VND`. */
  currency?: string;
}
/**
 * `PATCH /v1/console/organizations/:id/vouchers/:voucherId`. `expectedUpdatedAt` is the voucher's
 * `updatedAt` as the Owner reviewed it. Required when an Owner activates (`status: 'ACTIVE'`) while the
 * organization requires approval: a draft changed since is a 409, so nobody's edit goes live unseen
 * (OCT-324). Ignored otherwise.
 */
export type ConsoleVoucherPatch = UpdateVoucherRequest & { expectedUpdatedAt?: string };

/**
 * `POST /v1/console/organizations/:id/vouchers/:voucherId/approve`. `approvalRequestId` is the
 * submission the Owner reviewed (`approval.id`): a voucher withdrawn and submitted again since is a 409.
 */
export interface VoucherApproveInput {
  approvalRequestId: string;
}
/** The longest reason the Owner gives for giving a member a voucher, after trimming. */
export const VOUCHER_GIVE_MAX_REASON_LENGTH = 500;
/**
 * `POST /v1/console/organizations/:id/vouchers/:voucherId/end`: the Owner ends a published voucher now
 * ("End now"). It becomes `EXPIRED` and can't be restored (`VoucherEndedEarly`). With `refundUnused`,
 * every unused copy a member bought with points is cancelled and its points refunded, each under the
 * refund policy it was claimed under; given and free copies, and used ones, are never touched.
 */
export interface VoucherEndInput {
  /** Cancel and refund the unused copies bought with points. Default false. */
  refundUnused?: boolean;
  /** Change nothing: answer the copies it would affect, for the confirm dialog. Default false. */
  dryRun?: boolean;
}

/** The copies of one voucher, by what ending it does to them. */
export interface VoucherEndCopies {
  /** Unused copies bought with points: refundable, under each one's refund policy. */
  paidUnused: number;
  /** Unused copies given or claimed for free: they stay usable until their own deadline. */
  freeUnused: number;
  /** Used copies: unchanged. */
  used: number;
  /** Claims or uses the chain hasn't settled yet: left alone. */
  pending: number;
}

/** A copy `refundUnused` couldn't refund, and why (its refund policy, a use in flight, …). */
export interface VoucherEndNotRefunded {
  voucherOwnershipId: string;
  serialCode: string;
  reason: string;
}

export interface VoucherEndResult {
  dryRun: boolean;
  /** The voucher as it is now: `EXPIRED` with `endedEarly`, unless `dryRun`. */
  voucher: VoucherDto;
  /** The copies before ending (dry run), or as they are after it. */
  copies: VoucherEndCopies;
  /** Copies cancelled and refunded by this call. */
  refunded: number;
  notRefunded: VoucherEndNotRefunded[];
}

/**
 * `POST /v1/console/organizations/:id/vouchers/:voucherId/give`: the Owner gives one member a copy, on
 * the rules of `POST /v1/rewards/vouchers/:id/grant` (stock, per-member limit, a live voucher, an active
 * member). Answers a `ClaimVoucherResponse`; the copy is `RESERVED` until the chain issues it.
 */
export interface VoucherGiveInput {
  organizationEndUserId: string;
  /** 1–500 characters after trimming: why. Kept on the copy, never on chain; the audit log has ids only. */
  reason: string;
  /** Persist the same key across retries, as for the API grant. */
  idempotencyKey: string;
}
/** `POST /v1/console/organizations/:id/vouchers/:voucherId/reject`. */
export interface VoucherRejectInput {
  /** The submission the Owner reviewed (`approval.id`), as for approving. */
  approvalRequestId: string;
  /** 1–500 characters, shown to whoever submitted it. */
  reason: string;
}

/**
 * Creating a voucher from the console session, which is stricter than `CreateVoucherRequest`: it is
 * always a `DRAFT`, activated afterwards with `PATCH { status: 'ACTIVE' }`, and `pointsCost` must be
 * sent (0 for a free reward). The Owner and a Business Developer may create one.
 */
export interface ConsoleVoucherInput extends Omit<CreateVoucherRequest, 'status'> {
  pointsCost: number;
  /** Only `DRAFT`, which is also the default; any other status is a 400. */
  status?: 'DRAFT';
}
