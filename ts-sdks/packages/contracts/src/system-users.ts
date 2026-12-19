import type { OrganizationType } from './console.js';
import type { OrganizationVerificationStatus } from './onboarding.js';

/** Platform identity roles. Organization membership is a separate authorization dimension. */
export const SYSTEM_ROLES = ['SYSTEM_USER', 'SYSTEM_ADMIN'] as const;

export type SystemRole = (typeof SYSTEM_ROLES)[number];

export type OrganizationPersona = 'BUSINESS_OWNER' | 'BUSINESS_DEVELOPER';

/** Why OctaP suspended an organization (OCT-439). */
export const ORGANIZATION_SUSPENSION_REASONS = [
  'UNPAID_LICENSE',
  'TERMS_VIOLATION',
  'SUSPECTED_FRAUD',
  'SECURITY_INCIDENT',
  'LEGAL_REQUEST',
  'OTHER',
] as const;

export type OrganizationSuspensionReason = (typeof ORGANIZATION_SUSPENSION_REASONS)[number];

/**
 * The reasons OctaP may suspend for at once (`noticeDays: 0`): waiting would let the harm go on. Any
 * other reason gives the organization notice first.
 */
export const IMMEDIATE_SUSPENSION_REASONS = [
  'SUSPECTED_FRAUD',
  'SECURITY_INCIDENT',
  'LEGAL_REQUEST',
] as const satisfies readonly OrganizationSuspensionReason[];

/**
 * The fewest days of notice a suspension gives when it isn't at once (0 days, for
 * `IMMEDIATE_SUSPENSION_REASONS` only): Vietnam's Law on E-commerce 122/2025/QH15, Art. 17.2.g.
 */
export const MIN_SUSPENSION_NOTICE_DAYS = 5;
/** Days of notice a suspension gives when the System Admin names none. */
export const DEFAULT_SUSPENSION_NOTICE_DAYS = 7;
/** The most days of notice a suspension may give. */
export const MAX_SUSPENSION_NOTICE_DAYS = 30;

/**
 * A suspension OctaP scheduled for an organization that is still active: its team keeps working
 * until `effectiveAt`, and sees this in the console meanwhile. Why OctaP decided it stays internal.
 */
export interface ScheduledSuspension {
  effectiveAt: string;
  /** What OctaP wrote for the organization's team, or null when it wrote nothing. */
  notice: string | null;
  /** Where to write if they think it is a mistake (`OCTAP_SUPPORT_EMAIL`), or null when not set. */
  contactEmail: string | null;
}

/**
 * A closing approved for the organization (#19). While OctaP suspends the organization the countdown
 * is paused: `paused` is true and `closesAt` null, as the date moves later by however long the
 * suspension lasts and is set again at reinstatement.
 */
export interface ScheduledClosure {
  /** When the organization closes; null while paused. */
  closesAt: string | null;
  paused: boolean;
}

/**
 * An organization that closed (#19, archived) where the user is still an Owner. Its console is closed,
 * except Audit › Sealed records, read-only: the sealed periods, checking them and exporting them.
 */
export interface ArchivedOrganization {
  organizationId: string;
  name: string;
  slug: string;
  /** When it closed. */
  closedAt: string;
}

/**
 * An organization OctaP suspended that the user belongs to. Its pages stay closed; this says when,
 * with the notice written for its team. Why OctaP decided it (its reason code and its own reason)
 * stays internal.
 */
export interface SuspendedOrganization {
  organizationId: string;
  name: string;
  slug: string;
  persona: OrganizationPersona;
  suspendedAt: string;
  /** What OctaP wrote for the organization's team, or null when it wrote nothing. */
  notice: string | null;
  /** Where to write if they think it is a mistake (`OCTAP_SUPPORT_EMAIL`), or null when not set. */
  contactEmail: string | null;
  /** Set while a closing was approved before or during the suspension: paused until reinstatement. */
  scheduledClosure?: ScheduledClosure;
}

export interface ConsoleIdentity {
  user: { id: string; email: string; fullName: string; avatarUrl: string | null; systemRole: SystemRole };
  organizations: Array<{
    organizationId: string;
    name: string;
    slug: string;
    persona: OrganizationPersona;
    /** The registered legal type, or null when the organization has none yet. */
    organizationType: OrganizationType | null;
    /** The registered legal representative, or null when the organization has none yet. */
    representativeName: string | null;
    /** The display logo, an https URL the Owner hosts, or null when none is set. */
    logoUrl: string | null;
    /**
     * Whether OctaP checked who is behind it. Anything but `VERIFIED` means the console can only
     * open its verification (`VERIFICATION_REQUIRED`) until its Owner verifies it.
     */
    verificationStatus: OrganizationVerificationStatus;
    /**
     * Whether the console can open only its verification, closing and founder change now
     * (`VERIFICATION_REQUIRED`): not `VERIFIED`, where eKYC is set up. Read this, not
     * `verificationStatus`, to decide what to open: without eKYC nothing is blocked.
     */
    verificationRequired: boolean;
    /** Set while OctaP has scheduled a suspension of this organization; absent otherwise. */
    scheduledSuspension?: ScheduledSuspension;
    /** Set while the organization is closing (its closing was approved; never paused here); absent otherwise. */
    scheduledClosure?: ScheduledClosure;
  }>;
  /** Organizations the user belongs to that OctaP suspended, apart from the active ones above. */
  suspendedOrganizations: SuspendedOrganization[];
  /** Organizations that closed where the user is an Owner: only their sealed records can be read. */
  archivedOrganizations: ArchivedOrganization[];
  /** Expiration of the Google credential; Core does not issue a separate console token. */
  expiresAt: string;
}
