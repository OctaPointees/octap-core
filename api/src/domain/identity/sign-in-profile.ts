import { BadRequestException } from '@nestjs/common';
import type { CustomerGender, SignInProfileField } from '@octap/contracts';

/** Every detail a business may ask a new customer for on the sign-in page, in the page's order. */
export const SIGN_IN_PROFILE_FIELDS: readonly SignInProfileField[] = ['DATE_OF_BIRTH', 'GENDER', 'ADDRESS'];
const GENDERS: readonly CustomerGender[] = ['MALE', 'FEMALE', 'OTHER'];
const ADDRESS_MAX = 200;
const OLDEST_BIRTH_YEAR = 1900;

/** What a new customer gave on the sign-in page. A detail they left empty is absent. */
export interface CustomerProfileInput {
  dateOfBirth?: string;
  gender?: CustomerGender;
  address?: string;
}

/**
 * The list a business saves (`PUT …/sign-in-profile-fields`): known fields, each once, kept in the
 * page's order so the saved list and the audit entry don't depend on the order they were sent in.
 */
export function signInProfileFields(value: unknown): SignInProfileField[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string'))
    throw new BadRequestException(`fields must be a list of ${SIGN_IN_PROFILE_FIELDS.join(', ')}`);
  const unknown = value.find((entry) => !SIGN_IN_PROFILE_FIELDS.includes(entry as SignInProfileField));
  if (unknown !== undefined)
    throw new BadRequestException(`${unknown} is not a sign-in field. Use ${SIGN_IN_PROFILE_FIELDS.join(', ')}.`);
  return SIGN_IN_PROFILE_FIELDS.filter((field) => value.includes(field));
}

/** Empty, `null` or only spaces: the customer left it out. */
const blank = (value: unknown) => value === undefined || value === null || (typeof value === 'string' && !value.trim());

/** `YYYY-MM-DD`, a real day, from 1900 up to today (UTC). */
function dateOfBirth(value: unknown, today: Date): string {
  const text = typeof value === 'string' ? value.trim() : '';
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  const day = match ? new Date(Date.UTC(+match[1], +match[2] - 1, +match[3])) : null;
  if (!match || !day || day.toISOString().slice(0, 10) !== text)
    throw new BadRequestException('Enter your date of birth as a real date, e.g. 1995-08-24.');
  if (day.getUTCFullYear() < OLDEST_BIRTH_YEAR || text > today.toISOString().slice(0, 10))
    throw new BadRequestException('Enter your date of birth: it can’t be in the future.');
  return text;
}

/**
 * The optional details a new customer typed, checked. A detail the business doesn't ask for is
 * refused rather than dropped, so a page and Core that disagree show up at once.
 */
export function customerProfile(
  body: { dateOfBirth?: unknown; gender?: unknown; address?: unknown },
  asked: readonly SignInProfileField[],
  today = new Date(),
): CustomerProfileInput {
  const given: Array<[SignInProfileField, unknown]> = [
    ['DATE_OF_BIRTH', body.dateOfBirth],
    ['GENDER', body.gender],
    ['ADDRESS', body.address],
  ];
  const extra = given.find(([field, value]) => !blank(value) && !asked.includes(field));
  if (extra) throw new BadRequestException(`This business doesn't ask for ${extra[0]} at sign-in.`);

  const profile: CustomerProfileInput = {};
  if (!blank(body.dateOfBirth)) profile.dateOfBirth = dateOfBirth(body.dateOfBirth, today);
  if (!blank(body.gender)) {
    if (!GENDERS.includes(body.gender as CustomerGender))
      throw new BadRequestException(`gender must be ${GENDERS.join(', ')}, or left out.`);
    profile.gender = body.gender as CustomerGender;
  }
  if (!blank(body.address)) {
    const address = typeof body.address === 'string' ? body.address.trim().replace(/\s+/g, ' ') : '';
    // eslint-disable-next-line no-control-regex
    if (!address || address.length > ADDRESS_MAX || /[\u0000-\u001f\u007f]/.test(address))
      throw new BadRequestException(`Enter your address, up to ${ADDRESS_MAX} characters.`);
    profile.address = address;
  }
  return profile;
}

/** The fields a profile holds: what the customer agreed to share with the business they signed up at. */
export const profileFieldsOf = (profile: CustomerProfileInput): SignInProfileField[] =>
  SIGN_IN_PROFILE_FIELDS.filter(
    (field) =>
      (field === 'DATE_OF_BIRTH' && profile.dateOfBirth !== undefined) ||
      (field === 'GENDER' && profile.gender !== undefined) ||
      (field === 'ADDRESS' && profile.address !== undefined),
  );
