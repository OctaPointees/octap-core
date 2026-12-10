import type { OrganizationType } from './console.js';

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
 * An organization OctaP suspended that the user belongs to. Its pages stay closed; this says why.
 * The System Admin's internal reason is never here, only the notice written for its team.
 */
export interface SuspendedOrganization {
  organizationId: string;
  name: string;
  slug: string;
  persona: OrganizationPersona;
  suspendedAt: string;
  /** Null for an organization suspended through a reviewed request, which records no code. */
  reasonCode: OrganizationSuspensionReason | null;
  /** What OctaP wrote for the organization's team, or null when it wrote nothing. */
  notice: string | null;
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
  }>;
  /** Organizations the user belongs to that OctaP suspended, apart from the active ones above. */
  suspendedOrganizations: SuspendedOrganization[];
  /** Expiration of the Google credential; Core does not issue a separate console token. */
  expiresAt: string;
}
