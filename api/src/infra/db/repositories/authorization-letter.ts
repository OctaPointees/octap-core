import { AUTHORIZATION_LETTER_MAX_AGE_DAYS, AUTHORIZATION_LETTER_MAX_VALIDITY_MONTHS } from '@octap/contracts';

const DAY_MS = 86_400_000;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Today in Vietnam (UTC+7), as `YYYY-MM-DD`: the letter's dates are Vietnamese calendar days. */
export function vietnamToday(now: Date): string {
  return new Date(now.getTime() + 7 * 3_600_000).toISOString().slice(0, 10);
}

const validDate = (value: string) =>
  ISO_DATE.test(value) && new Date(`${value}T00:00:00Z`).toISOString().startsWith(value);

/**
 * The last day a letter signed on `signedOn` may run to: `AUTHORIZATION_LETTER_MAX_VALIDITY_MONTHS`
 * later, the same day of the month (the month's last day when it has no such day).
 */
export function latestExpiry(signedOn: string): string {
  const [year, month, day] = signedOn.split('-').map(Number);
  const target = new Date(Date.UTC(year, month - 1 + AUTHORIZATION_LETTER_MAX_VALIDITY_MONTHS, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(day, lastDay));
  return target.toISOString().slice(0, 10);
}

/**
 * Why an authorization letter's dates won't do, or null when they will: signed on a real date no later
 * than today and at most `AUTHORIZATION_LETTER_MAX_AGE_DAYS` ago, and expiring after today, after it
 * was signed and at most `AUTHORIZATION_LETTER_MAX_VALIDITY_MONTHS` after (`latestExpiry`).
 */
export function authorizationDatesProblem(signedOn: string, expiresOn: string, now: Date): string | null {
  if (!validDate(signedOn) || !validDate(expiresOn))
    return 'Type the authorization letter’s signing date and expiry as YYYY-MM-DD';
  const today = vietnamToday(now);
  if (signedOn > today) return 'The authorization letter can’t be signed after today';
  const oldest = new Date(new Date(`${today}T00:00:00Z`).getTime() - AUTHORIZATION_LETTER_MAX_AGE_DAYS * DAY_MS)
    .toISOString()
    .slice(0, 10);
  if (signedOn < oldest)
    return `The authorization letter must be signed within the last ${AUTHORIZATION_LETTER_MAX_AGE_DAYS} days`;
  if (expiresOn <= today) return 'The authorization letter has expired: ask the legal representative for a new one';
  if (expiresOn <= signedOn) return 'The authorization letter must expire after it was signed';
  if (expiresOn > latestExpiry(signedOn))
    return `An authorization counts for at most ${AUTHORIZATION_LETTER_MAX_VALIDITY_MONTHS} months from signing: type ${latestExpiry(signedOn)} or earlier (also for a letter with no end date)`;
  return null;
}

/** The end of the letter's last day, Vietnam time: when an authorization stops counting. */
export function authorizedUntil(expiresOn: string): Date {
  return new Date(`${expiresOn}T23:59:59.999+07:00`);
}

/** A name for comparing: no diacritics, one space, upper case (as a CCCD prints it). */
export const comparableName = (name: string) =>
  name
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .replace(/đ/gi, 'D')
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase();

/**
 * Whether `name` is one of the legal representatives: a company may have several (Law on Enterprises
 * 2020, Art. 12). Compared as a CCCD prints names.
 */
export function isListedRepresentative(name: string | null | undefined, representatives: string[]): boolean {
  if (!name?.trim()) return false;
  const wanted = comparableName(name);
  return representatives.some((representative) => comparableName(representative) === wanted);
}
