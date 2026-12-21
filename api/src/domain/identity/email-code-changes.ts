import { EMAIL_CODE_REQUIRED, type EmailCodeRequiredError } from '@octap/contracts';

/**
 * The console changes that need a code from the user's own sign-in email first: the ones that
 * affect the business's customers, or that open a way to their data (a key, a webhook, an export, a
 * site allowed to host the sign-in popup). One list, read by the console guard (a console user
 * without an open window gets `EMAIL_CODE_REQUIRED`) and by MCP (a guarded change is refused, and
 * never prepared for the user to confirm; an export is a read there, as MCP reads members anyway).
 *
 * Changes that reduce exposure stay fast, so someone cleaning up after an incident isn't slowed
 * down: suspending a Business Developer, revoking a key, pausing a campaign, turning a webhook off.
 * Changing anyone's role needs the code, and so does suspending an Owner, which the staff route
 * checks itself (this list sees only the request, not whom it suspends).
 *
 * Editing a campaign isn't listed for the same reason: it needs a code only once the campaign is
 * approved, which the request alone can't say. Its route checks under the campaign's lock
 * (`EDITING_AN_APPROVED_CAMPAIGN`), with the same answers.
 */
interface EmailCodeChange {
  /** What the change is, for the refusal's message. */
  name: string;
  method: string;
  /** The path after `/v1/console/organizations/:organizationId/`, in lower case. */
  path: RegExp;
  /** When only some bodies of the route need a code. */
  when?: (body: Record<string, unknown>) => boolean;
  /**
   * Only the Owner may make it: a Business Developer gets the route's own refusal instead of being
   * asked for a code first. Set only where the route itself is Owner-only, or a Developer would skip
   * the code.
   */
  ownerOnly?: true;
  /**
   * Made in the console with no code, but still never through an AI app (MCP): creating a sandbox
   * API key, whose secret an AI must not receive, and inviting a Business Developer. Decided by
   * Khánh, 2026-12-19: connecting a test system or bringing in the team shouldn't wait for an email.
   * A live key needs the code (Khánh, 2026-12-20): it reaches real members and points.
   */
  noCodeInConsole?: true;
}

const ID = '[^/]+';

export const EMAIL_CODE_CHANGES: readonly EmailCodeChange[] = [
  {
    // An Owner or a Business Developer (role gaps, Hiếu 2026-12-21): each confirms with a code.
    name: 'blocking or unblocking a member',
    method: 'PATCH',
    path: new RegExp(`^members/${ID}$`),
    when: (body) => 'status' in body,
  },
  {
    // Role gaps (Hiếu 2026-12-21): the Owner alone, from a member's transactions.
    name: 'reversing a transaction',
    method: 'POST',
    path: new RegExp(`^transactions/${ID}/reverse$`),
    ownerOnly: true,
  },
  {
    // Role gaps (Hiếu 2026-12-21): a fix that gives a member something, from their dispute: the Owner alone.
    name: "fixing a member's dispute",
    method: 'POST',
    path: new RegExp(`^disputes/${ID}/(reverse|reissue|credit)$`),
    ownerOnly: true,
  },
  {
    name: "setting a member's level by hand",
    method: 'PUT',
    path: new RegExp(`^members/${ID}/level$`),
    ownerOnly: true,
  },
  {
    name: "removing a member's level set by hand",
    method: 'DELETE',
    path: new RegExp(`^members/${ID}/level/manual$`),
    ownerOnly: true,
  },
  {
    // Any Owner may set the program up; each confirms it with a code from their own email.
    name: 'setting up the loyalty program',
    method: 'POST',
    path: /^change-requests$/,
    when: (body) => body.requestType === 'PROVISION_PROGRAM',
    ownerOnly: true,
  },
  {
    name: 'changing the budget cap',
    method: 'POST',
    path: /^change-requests$/,
    when: (body) => body.requestType === 'PROGRAM_CAP_CHANGE',
    ownerOnly: true,
  },
  {
    name: 'closing the organization',
    method: 'POST',
    path: /^change-requests$/,
    when: (body) => body.requestType === 'DEACTIVATE',
    ownerOnly: true,
  },
  { name: 'changing the membership levels', method: 'PUT', path: /^membership$/, ownerOnly: true },
  { name: 'changing what the sign-in page asks customers', method: 'PUT', path: /^sign-in-profile-fields$/ },
  { name: 'ending a campaign', method: 'POST', path: new RegExp(`^campaigns/${ID}/end$`), ownerOnly: true },
  { name: 'archiving a campaign', method: 'POST', path: new RegExp(`^campaigns/${ID}/archive$`), ownerOnly: true },
  {
    // A live key reaches real members and points; a body without `environment` makes a live one.
    name: 'creating a live API key',
    method: 'POST',
    path: /^api-credentials$/,
    when: (body) => body.environment !== 'SANDBOX',
  },
  { name: 'creating a sandbox API key', method: 'POST', path: /^api-credentials$/, noCodeInConsole: true },
  { name: 'adding a webhook endpoint', method: 'POST', path: /^webhooks\/endpoints$/ },
  {
    name: "changing a webhook endpoint's secret",
    method: 'POST',
    path: new RegExp(`^webhooks/endpoints/${ID}/rotate-secret$`),
  },
  { name: 'exporting a CSV', method: 'POST', path: /^exports$/ },
  { name: 'exporting a file', method: 'POST', path: /^export-jobs$/ },
  { name: 'changing which sites may host the sign-in popup', method: 'PUT', path: /^sign-in-origins$/ },
  {
    name: 'giving a staff member access again',
    method: 'PATCH',
    path: new RegExp(`^staff/${ID}$`),
    when: (body) => body.status !== 'SUSPENDED' && body.persona === undefined,
    ownerOnly: true,
  },
  {
    name: "changing a staff member's role",
    method: 'PATCH',
    path: new RegExp(`^staff/${ID}$`),
    when: (body) => body.persona !== undefined,
    ownerOnly: true,
  },
  // Before the next entry: inviting an Owner asks for a code, as making someone an Owner does.
  {
    name: 'inviting an Owner',
    method: 'POST',
    path: /^invitations$/,
    when: (body) => body.persona === 'BUSINESS_OWNER',
    ownerOnly: true,
  },
  { name: 'inviting a staff member', method: 'POST', path: /^invitations$/, ownerOnly: true, noCodeInConsole: true },
  { name: 'asking to change the founder', method: 'POST', path: /^founder-change$/, ownerOnly: true },
];

/**
 * The change `method` `path` makes, when it needs an email code; `undefined` otherwise. `path` is
 * the whole request path (`/v1/console/organizations/<id>/members/<id>`), without the query string.
 */
export function emailCodeChangeOf(
  method: string | undefined,
  path: string | undefined,
  organizationId: string,
  body: unknown,
): string | undefined {
  return emailCodeEntryOf(method, path, organizationId, body)?.name;
}

/** The whole entry `emailCodeChangeOf` names, for the guard, which also reads `ownerOnly`. */
export function emailCodeEntryOf(
  method: string | undefined,
  path: string | undefined,
  organizationId: string,
  body: unknown,
): EmailCodeChange | undefined {
  // Express matches routes regardless of case and of a trailing slash, so this does too.
  const prefix = `/v1/console/organizations/${organizationId}/`.toLowerCase();
  const lower = path?.toLowerCase();
  if (!method || !lower?.startsWith(prefix)) return undefined;
  const rest = lower.slice(prefix.length).replace(/\/+$/, '');
  const fields = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  return EMAIL_CODE_CHANGES.find(
    (change) =>
      change.method === method.toUpperCase() && change.path.test(rest) && (!change.when || change.when(fields)),
  );
}

/**
 * Editing an ACTIVE or PAUSED campaign: moving its end can end it at once, and turning auto-apply on
 * boosts every earn, so it weighs as much as ending it. A DRAFT boosts nothing and edits freely.
 */
export const EDITING_AN_APPROVED_CAMPAIGN = 'editing an approved campaign';

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** The console's refusal: the user asks for a code, sends it back, then repeats the change. */
export const emailCodeNeeded = (change: string) =>
  `${capitalize(change)} needs a code from your sign-in email first. Nothing was changed.`;

/** The 403 body that asks the console for a code (`EMAIL_CODE_REQUIRED`). */
export const emailCodeRequiredBody = (change: string): EmailCodeRequiredError => ({
  statusCode: 403,
  error: 'Forbidden',
  code: EMAIL_CODE_REQUIRED,
  message: emailCodeNeeded(change),
});

/**
 * Why an MCP host can't make a change that needs an email code: getting the AI to pass a code along
 * would weaken the check, so the user makes it in the console.
 */
export const emailCodeOnlyInConsole = (change: string) =>
  `${capitalize(change)} needs a code from your sign-in email, so it can't be done through an AI app. Do it in the OctaP console.`;
