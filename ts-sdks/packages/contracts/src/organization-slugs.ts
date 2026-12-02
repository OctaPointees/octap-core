/**
 * Organization slugs (OCT-367): an organization's address (`/orgs/:slug` today, a subdomain later).
 * One set of rules for the application, the public resolve route, the availability check and a
 * rename, so a slug that passes one passes all.
 */

export const SLUG_MIN_LENGTH = 3;
export const SLUG_MAX_LENGTH = 48;
/** How long a renamed organization's old slug keeps redirecting, and stays taken. */
export const SLUG_REDIRECT_DAYS = 90;

/**
 * Names Core or the web route, or might: never an organization's slug. One list, so a new route
 * name is reserved everywhere at once.
 */
export const RESERVED_SLUGS: readonly string[] = [
  'about',
  'account',
  'admin',
  'api',
  'app',
  'assets',
  'auth',
  'billing',
  'blog',
  'callback',
  'console',
  'dashboard',
  'dev',
  'developer',
  'developers',
  'docs',
  'help',
  'login',
  'logout',
  'mail',
  'mcp',
  'merchant',
  'new',
  'oauth',
  'octap',
  'onboarding',
  'org',
  'organizations',
  'orgs',
  'partner',
  'partners',
  'platform',
  'pricing',
  'root',
  'settings',
  'signin',
  'signup',
  'staging',
  'static',
  'status',
  'support',
  'system',
  'test',
  'v1',
  'www',
];

export type SlugProblem = 'INVALID' | 'RESERVED';

/** Trimmed and lowercased: `' My-Shop '` is `my-shop`. */
export const normalizeSlug = (value: string) => value.trim().toLowerCase();

/**
 * What's wrong with an already normalized slug, or `null`. Valid: 3–48 characters of `a-z`, `0-9`
 * and single hyphens, not starting or ending with a hyphen, and not reserved.
 */
export function slugProblem(slug: string): SlugProblem | null {
  if (slug.length < SLUG_MIN_LENGTH || slug.length > SLUG_MAX_LENGTH || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug))
    return 'INVALID';
  return RESERVED_SLUGS.includes(slug) ? 'RESERVED' : null;
}

/** Explains a problem to the person choosing a slug. */
export function slugProblemMessage(problem: SlugProblem): string {
  return problem === 'RESERVED'
    ? 'That address is reserved by OctaP; choose another'
    : `Use ${SLUG_MIN_LENGTH}–${SLUG_MAX_LENGTH} lowercase letters, numbers or single hyphens, not starting or ending with a hyphen`;
}

/**
 * The plain slug a business name suggests: diacritics stripped (`đ` becomes `d`, which Unicode
 * doesn't decompose), anything else that isn't a letter or digit turned into single hyphens, cut to
 * fit. `Cà Phê Sữa Đá` gives `ca-phe-sua-da`. `null` when nothing usable is left.
 */
export function slugFromName(name: string): string | null {
  const plain = name
    .replace(/[đĐ]/g, 'd')
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const cut = plain.slice(0, SLUG_MAX_LENGTH).replace(/-+$/, '');
  return cut.length >= SLUG_MIN_LENGTH ? cut : null;
}

/**
 * Slugs to offer for a business name, best first: the plain one, then variants with a short
 * suffix, each valid and short enough. The caller keeps the available ones.
 */
export function slugCandidates(name: string, suffixes: readonly string[]): string[] {
  const base = slugFromName(name);
  if (!base) return [];
  const variants = suffixes.map((suffix) => {
    const room = SLUG_MAX_LENGTH - suffix.length - 1;
    return `${base.slice(0, room).replace(/-+$/, '')}-${suffix}`;
  });
  return [base, ...variants].filter((slug, i, all) => slugProblem(slug) === null && all.indexOf(slug) === i);
}

/** `GET /v1/console/organization-slugs/check?slug=&name=`. */
export interface OrganizationSlugCheckQuery {
  /** The slug to check; normalized first. */
  slug?: string;
  /** A business name to suggest slugs from. */
  name?: string;
}

export interface OrganizationSlugCheck {
  /** The normalized slug checked, or `null` when only `name` was given. */
  slug: string | null;
  available: boolean;
  /** Why it isn't available, or `null` when it is (or nothing was checked). */
  reason: 'TAKEN' | 'RESERVED' | 'INVALID' | null;
  /** Up to 3 available slugs from `name`, best first. Empty without `name`. */
  suggestions: string[];
}

/**
 * `GET /v1/organizations/resolve/:slug`. A slug an organization was renamed away from in the last
 * `SLUG_REDIRECT_DAYS` days resolves too, with `redirectTo`: its current slug.
 */
export interface ResolvedOrganization {
  organizationId: string;
  name: string;
  /** The organization's current slug. */
  slug: string;
  /** Set when the slug asked for is an old one: send the visitor here. */
  redirectTo?: string;
}

/**
 * How often an organization may change its slug: at most `SLUG_CHANGES_PER_WINDOW` changes in
 * `SLUG_CHANGE_WINDOW_DAYS` days. Each change keeps the old slug taken for `SLUG_REDIRECT_DAYS` days,
 * so without a limit one organization could hold many slugs; a few changes still allow fixing a typo.
 */
export const SLUG_CHANGES_PER_WINDOW = 3;
export const SLUG_CHANGE_WINDOW_DAYS = 30;

/**
 * `PUT /v1/console/organizations/:organizationId/slug`: the Owner changes the slug, applied at once
 * with no review. Normalized and checked like an application's.
 */
export interface ChangeOrganizationSlugInput {
  slug: string;
}

export interface OrganizationSlugChange {
  /** The new, normalized slug. */
  slug: string;
  /** The old slug, which redirects to the new one until `redirectUntil`. */
  previousSlug: string;
  redirectUntil: string;
}
