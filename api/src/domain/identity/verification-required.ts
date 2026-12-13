import type { OrganizationVerificationStatus } from '@octap/contracts';

/**
 * An active organization that isn't `VERIFIED` (it existed before eKYC, or an approved identity
 * change set it back) can't be used from the console until its Owner verifies it, like a new one.
 * The console still reaches what verifying needs: reading the organization (`GET` on it) and its own
 * verification (`…/verification`, its consents, identity, certificate, challenge and attempts). The
 * business's API keys, its customers, the member portal, webhooks and the workers are untouched:
 * only the console guard reads this, so customers keep earning and redeeming.
 *
 * `POST …/verification` (the email code check) shares the prefix; it changes nothing on its own.
 */
const ALLOWED: readonly { method?: string; path: RegExp }[] = [
  { method: 'GET', path: /^$/ },
  { path: /^verification(\/.*)?$/ },
];

/**
 * Whether a console request to an organization in `status` may go ahead. `path` is the whole
 * request path (`/v1/console/organizations/<id>/...`), without the query string; a path outside
 * the organization's console routes isn't this rule's to judge.
 */
export function verificationAllows(
  status: OrganizationVerificationStatus,
  method: string | undefined,
  path: string | undefined,
  organizationId: string,
): boolean {
  if (status === 'VERIFIED') return true;
  // Express matches routes regardless of case and of a trailing slash, so this does too.
  const prefix = `/v1/console/organizations/${organizationId}`.toLowerCase();
  const lower = path?.toLowerCase().replace(/\/+$/, '');
  if (!lower || (lower !== prefix && !lower.startsWith(`${prefix}/`))) return true;
  const rest = lower.slice(prefix.length).replace(/^\/+/, '');
  const verb = (method ?? '').toUpperCase();
  return ALLOWED.some((entry) => (!entry.method || entry.method === verb) && entry.path.test(rest));
}

/** The refusal's message, for the console and for MCP. */
export function verificationNeeded(status: OrganizationVerificationStatus): string {
  if (status === 'IN_REVIEW')
    return 'OctaP is reviewing who is behind this organization. It can be used once OctaP accepts it.';
  if (status === 'REJECTED') return 'OctaP could not verify who is behind this organization. Contact OctaP.';
  return "This organization's Owner must verify who is behind it before it can be used. Nothing was changed.";
}
