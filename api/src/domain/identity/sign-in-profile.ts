import { BadRequestException } from '@nestjs/common';
import type {
  CustomerGender,
  CustomerIncomeBand,
  CustomerMaritalStatus,
  MarketingChannel,
  SignInProfileField,
} from '@octap/contracts';

/** Every detail a business may ask a new member for on the sign-in page, in the page's order. */
export const SIGN_IN_PROFILE_FIELDS: readonly SignInProfileField[] = [
  'DATE_OF_BIRTH',
  'GENDER',
  'ADDRESS',
  'OCCUPATION',
  'MONTHLY_INCOME',
  'MARITAL_STATUS',
  'MARKETING_EMAIL',
  'MARKETING_SMS',
  'MARKETING_ZALO',
];
/** The marketing channels, each with the sign-in field that asks about it and its body key. */
export const MARKETING_CHANNELS: ReadonlyArray<{
  channel: MarketingChannel;
  field: SignInProfileField;
  key: 'marketingEmail' | 'marketingSms' | 'marketingZalo';
}> = [
  { channel: 'EMAIL', field: 'MARKETING_EMAIL', key: 'marketingEmail' },
  { channel: 'SMS', field: 'MARKETING_SMS', key: 'marketingSms' },
  { channel: 'ZALO', field: 'MARKETING_ZALO', key: 'marketingZalo' },
];
/** The channels a business's sign-in fields ask about, in the page's order. */
export const marketingChannelsOf = (fields: readonly SignInProfileField[]): MarketingChannel[] =>
  MARKETING_CHANNELS.filter(({ field }) => fields.includes(field)).map(({ channel }) => channel);
const GENDERS: readonly CustomerGender[] = ['MALE', 'FEMALE', 'OTHER'];
const INCOME_BANDS: readonly CustomerIncomeBand[] = [
  'UNDER_5M',
  'FROM_5M_TO_10M',
  'FROM_10M_TO_20M',
  'FROM_20M_TO_50M',
  'OVER_50M',
];
const MARITAL_STATUSES: readonly CustomerMaritalStatus[] = ['SINGLE', 'MARRIED', 'DIVORCED', 'WIDOWED'];
const ADDRESS_MAX = 200;
const OCCUPATION_MAX = 100;
const OLDEST_BIRTH_YEAR = 1900;

/** What a new member gave on the sign-in page. A detail they left empty is absent. */
export interface CustomerProfileInput {
  dateOfBirth?: string;
  gender?: CustomerGender;
  address?: string;
  occupation?: string;
  monthlyIncome?: CustomerIncomeBand;
  maritalStatus?: CustomerMaritalStatus;
  /** The channels the customer agreed to get offers on; absent when they ticked none. */
  marketing?: MarketingChannel[];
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
  body: {
    dateOfBirth?: unknown;
    gender?: unknown;
    address?: unknown;
    occupation?: unknown;
    monthlyIncome?: unknown;
    maritalStatus?: unknown;
    marketingEmail?: unknown;
    marketingSms?: unknown;
    marketingZalo?: unknown;
  },
  asked: readonly SignInProfileField[],
  today = new Date(),
): CustomerProfileInput {
  const given: Array<[SignInProfileField, unknown]> = [
    ['DATE_OF_BIRTH', body.dateOfBirth],
    ['GENDER', body.gender],
    ['ADDRESS', body.address],
    ['OCCUPATION', body.occupation],
    ['MONTHLY_INCOME', body.monthlyIncome],
    ['MARITAL_STATUS', body.maritalStatus],
  ];
  // An unticked box says nothing, so only a ticked one must be a channel the business asks about.
  for (const { field, key } of MARKETING_CHANNELS) {
    const value = body[key];
    if (value !== undefined && value !== null && typeof value !== 'boolean')
      throw new BadRequestException(`${key} must be true or false.`);
    given.push([field, value === true ? true : undefined]);
  }
  const extra = given.find(([field, value]) => !blank(value) && !asked.includes(field));
  if (extra) throw new BadRequestException(`This business doesn't ask for ${extra[0]} at sign-in.`);

  const profile: CustomerProfileInput = {};
  if (!blank(body.dateOfBirth)) profile.dateOfBirth = dateOfBirth(body.dateOfBirth, today);
  if (!blank(body.gender)) {
    if (!GENDERS.includes(body.gender as CustomerGender))
      throw new BadRequestException(`gender must be ${GENDERS.join(', ')}, or left out.`);
    profile.gender = body.gender as CustomerGender;
  }
  if (!blank(body.address))
    profile.address = text(body.address, ADDRESS_MAX, `Enter your address, up to ${ADDRESS_MAX} characters.`);
  if (!blank(body.occupation))
    profile.occupation = text(
      body.occupation,
      OCCUPATION_MAX,
      `Enter your occupation, up to ${OCCUPATION_MAX} characters.`,
    );
  if (!blank(body.monthlyIncome)) {
    if (!INCOME_BANDS.includes(body.monthlyIncome as CustomerIncomeBand))
      throw new BadRequestException(`monthlyIncome must be ${INCOME_BANDS.join(', ')}, or left out.`);
    profile.monthlyIncome = body.monthlyIncome as CustomerIncomeBand;
  }
  if (!blank(body.maritalStatus)) {
    if (!MARITAL_STATUSES.includes(body.maritalStatus as CustomerMaritalStatus))
      throw new BadRequestException(`maritalStatus must be ${MARITAL_STATUSES.join(', ')}, or left out.`);
    profile.maritalStatus = body.maritalStatus as CustomerMaritalStatus;
  }
  const marketing = MARKETING_CHANNELS.filter(({ key }) => body[key] === true).map(({ channel }) => channel);
  if (marketing.length) profile.marketing = marketing;
  return profile;
}

/** Free text: trimmed, inner spaces collapsed, up to `max` characters, no control characters. */
function text(value: unknown, max: number, message: string): string {
  const clean = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
  // eslint-disable-next-line no-control-regex
  if (!clean || clean.length > max || /[\u0000-\u001f\u007f]/.test(clean)) throw new BadRequestException(message);
  return clean;
}
