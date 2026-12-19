import type { OrganizationVerificationStatus } from '@octap/contracts';

/**
 * An active organization that isn't `VERIFIED` (it existed before eKYC, or an approved identity
 * change set it back) can't be used from the console until its Owner verifies it, like a new one.
 * The console still reaches what verifying needs: reading the organization (`GET` on it) and its own
 * verification (`…/verification`, its consents, identity, certificate, challenge and attempts) and the
 * email code (`POST …/verification-code`). It
 * also reaches what must not wait for it: closing the organization (reading it, asking, taking it
 * back), and changing the founder, since a founder who left can't verify. The
 * business's API keys, its customers, the member portal, webhooks and the workers are untouched:
 * only the console guard reads this, so customers keep earning and redeeming.
 *
 * Leaving and handing over don't wait for verification either:
 * - closing (#19): asking (`POST …/change-requests` with `requestType: DEACTIVATE` only),
 *   `…/closure` and taking the request back, so a business made before
 *   eKYC can close without verifying;
 * - a founder change (`…/founder-change`, its objection and cancel), so the company isn't stuck when
 *   the founder it rested on leaves.
 */
const ALLOWED: readonly { method?: string; path: RegExp; when?: (body: unknown) => boolean }[] = [
  { method: 'GET', path: /^$/ },
  { path: /^verification(\/.*)?$/ },
  { method: 'POST', path: /^verification-code$/ },
  { path: /^closure(\/cancel)?$/ },
  // The same route takes requests about the program: only closing the organization goes through.
  {
    method: 'POST',
    path: /^change-requests$/,
    when: (body) => (body as { requestType?: unknown } | null | undefined)?.requestType === 'DEACTIVATE',
  },
  { path: /^founder-change(\/(objection|cancel))?$/ },
  // Who can be the new founder: the team's active Owners.
  { method: 'GET', path: /^staff$/ },
];

/**
 * Whether a console request to an organization in `status` may go ahead. `path` is the whole
 * request path (`/v1/console/organizations/<id>/...`), without the query string; a path outside
 * the organization's console routes isn't this rule's to judge. `body` is the request's body, read
 * only for the type of change request asked.
 */
export function verificationAllows(
  status: OrganizationVerificationStatus,
  method: string | undefined,
  path: string | undefined,
  organizationId: string,
  body?: unknown,
): boolean {
  if (status === 'VERIFIED') return true;
  // Express matches routes regardless of case and of a trailing slash, so this does too.
  const prefix = `/v1/console/organizations/${organizationId}`.toLowerCase();
  const lower = path?.toLowerCase().replace(/\/+$/, '');
  if (!lower || (lower !== prefix && !lower.startsWith(`${prefix}/`))) return true;
  const rest = lower.slice(prefix.length).replace(/^\/+/, '');
  const verb = (method ?? '').toUpperCase();
  return ALLOWED.some(
    (entry) => (!entry.method || entry.method === verb) && entry.path.test(rest) && (!entry.when || entry.when(body)),
  );
}

/** The refusal's message, for the console and for MCP. */
export function verificationNeeded(status: OrganizationVerificationStatus): string {
  if (status === 'IN_REVIEW')
    return 'OctaP is reviewing who is behind this organization. It can be used once OctaP accepts it.';
  if (status === 'REJECTED') return 'OctaP could not verify who is behind this organization. Contact OctaP.';
  return "This organization's Owner must verify who is behind it before it can be used. Nothing was changed.";
}
