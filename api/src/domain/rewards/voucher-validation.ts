import { BadRequestException } from '@nestjs/common';
import { VOUCHER_MAX_VALID_FOR_DAYS, type CreateVoucherRequest, type UpdateVoucherRequest } from '@octap/contracts';
import { assertVoucherTermsFit } from './voucher-terms.js';
import { UUID_PATTERN } from '#infra/db/repositories/console-access.js';

/** Date.parse normalizes impossible calendar dates, so validate the components first. */
function isIsoDateTime(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!match) return false;
  const [, yearText, monthText, dayText, hourText, minuteText, secondText, zone] = match;
  const [year, month, day, hour, minute, second] = [yearText, monthText, dayText, hourText, minuteText, secondText].map(
    Number,
  );
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (
    year < 1 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > days[month - 1] ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  )
    return false;
  if (zone !== 'Z' && (Number(zone.slice(1, 3)) > 23 || Number(zone.slice(4, 6)) > 59)) return false;
  return Number.isFinite(Date.parse(value));
}

/** Both are `integer` columns; undefined means "not sent". */
function assertPositiveInt32OrNull(name: string, value: unknown): void {
  if (value === undefined || value === null) return;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 2147483647) {
    throw new BadRequestException(`${name} must be a positive 32-bit integer or null`);
  }
}

/** `campaignId` (OCT-340), when sent: a campaign id. Whether it is this organization's is checked on write. */
export function assertCampaignId(value: unknown): void {
  if (value !== undefined && (typeof value !== 'string' || !UUID_PATTERN.test(value))) {
    throw new BadRequestException('campaignId must be a campaign id');
  }
}

/**
 * How far before the server's clock a new start may be: the browser's and the server's clocks
 * differ a little, and "starts now" is sent a moment before it arrives.
 */
export const PAST_DATE_GRACE_MS = 5 * 60 * 1000;

type DateFields = { startsAt?: Date | string | null; expiresAt?: Date | string | null };

const timeOf = (value: Date | string | null | undefined): number | null =>
  value === undefined || value === null ? null : value instanceof Date ? value.getTime() : Date.parse(value);

/**
 * A voucher's window can't be set in the past: a new or changed `startsAt` is now or later, and a
 * new or changed `expiresAt` is after now. A date that was already saved and is sent back
 * unchanged (`before`) stays as it is, so an older draft or a published voucher can still be edited.
 * Run after `validateVoucher`, so both dates are well formed.
 */
export function assertVoucherDatesAhead(next: DateFields, before?: DateFields, now = Date.now()): void {
  const changed = (key: keyof DateFields) => {
    const at = timeOf(next[key]);
    return at !== null && (before === undefined || at !== timeOf(before[key])) ? at : null;
  };
  const startsAt = changed('startsAt');
  if (startsAt !== null && startsAt < now - PAST_DATE_GRACE_MS)
    throw new BadRequestException('startsAt cannot be in the past');
  const expiresAt = changed('expiresAt');
  if (expiresAt !== null && expiresAt <= now) throw new BadRequestException('expiresAt must be in the future');
}

/** Shared by create and locked updates; reject malformed JSON before PostgreSQL sees it. */
export function validateVoucher(input: CreateVoucherRequest | UpdateVoucherRequest, partial = false): void {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new BadRequestException('Voucher body must be an object');
  }
  const allowed = [
    'code',
    'title',
    'description',
    'pointsCost',
    'discountType',
    'discountValue',
    'terms',
    'totalSupply',
    'perMemberLimit',
    'startsAt',
    'expiresAt',
    'validForDays',
    'metadata',
    'status',
    // Set only on create (OCT-340); a voucher never changes campaign.
    ...(partial ? [] : ['campaignId']),
  ];
  if (Object.keys(input).some((key) => !allowed.includes(key))) {
    throw new BadRequestException('Voucher body contains unsupported fields');
  }
  assertCampaignId((input as CreateVoucherRequest).campaignId);
  for (const key of ['code', 'title'] as const) {
    const value = input[key];
    if (
      (!partial || value !== undefined) &&
      (typeof value !== 'string' || !value.trim() || value.length > (key === 'code' ? 80 : 200))
    ) {
      throw new BadRequestException(`${key} must be a nonempty string within its length limit`);
    }
  }
  if (input.code !== undefined && !/^[a-zA-Z0-9_-]+$/.test(input.code)) {
    throw new BadRequestException('code must contain only letters, numbers, underscores or hyphens');
  }
  if (input.description !== undefined && (typeof input.description !== 'string' || input.description.length > 4000)) {
    throw new BadRequestException('description must be a string of at most 4000 characters');
  }
  if (input.pointsCost !== undefined && (!Number.isSafeInteger(input.pointsCost) || input.pointsCost < 0)) {
    throw new BadRequestException('pointsCost must be a nonnegative safe integer');
  }
  assertPositiveInt32OrNull('totalSupply', input.totalSupply);
  assertPositiveInt32OrNull('perMemberLimit', input.perMemberLimit);
  if (input.terms !== undefined && (!input.terms || typeof input.terms !== 'object' || Array.isArray(input.terms))) {
    throw new BadRequestException('terms must be an object');
  }
  if (
    (input.discountType !== undefined || (!partial && !input.terms)) &&
    !['PERCENTAGE', 'FIXED_AMOUNT', 'FREE_ITEM'].includes(input.discountType ?? '')
  ) {
    throw new BadRequestException('discountType must be PERCENTAGE, FIXED_AMOUNT or FREE_ITEM');
  }
  if (
    input.discountValue !== undefined &&
    input.discountValue !== null &&
    (typeof input.discountValue !== 'string' ||
      !/^\d{1,10}(\.\d{1,2})?$/.test(input.discountValue) ||
      Number(input.discountValue) <= 0)
  ) {
    throw new BadRequestException('discountValue must be a positive decimal string with at most two decimal places');
  }
  if (!partial && input.discountType && input.discountType !== 'FREE_ITEM' && !input.discountValue) {
    throw new BadRequestException('discountValue is required for a monetary or percentage reward');
  }
  if (input.discountType === 'PERCENTAGE' && input.discountValue && Number(input.discountValue) > 100) {
    throw new BadRequestException('Percentage discount cannot exceed 100');
  }
  for (const key of ['startsAt', 'expiresAt'] as const) {
    const value = input[key];
    if (value !== undefined && value !== null && (typeof value !== 'string' || !isIsoDateTime(value))) {
      throw new BadRequestException(`${key} must be an ISO date-time with a timezone or null`);
    }
  }
  if (
    input.validForDays !== undefined &&
    input.validForDays !== null &&
    (!Number.isInteger(input.validForDays) || input.validForDays < 1 || input.validForDays > VOUCHER_MAX_VALID_FOR_DAYS)
  ) {
    throw new BadRequestException(`validForDays must be an integer from 1 to ${VOUCHER_MAX_VALID_FOR_DAYS}, or null`);
  }
  if (input.startsAt && input.expiresAt && Date.parse(input.startsAt) >= Date.parse(input.expiresAt)) {
    throw new BadRequestException('expiresAt must be later than startsAt');
  }
  if (
    input.metadata !== undefined &&
    (!input.metadata || typeof input.metadata !== 'object' || Array.isArray(input.metadata))
  ) {
    throw new BadRequestException('metadata must be an object');
  }
  if (input.status !== undefined && !['DRAFT', 'ACTIVE', 'PAUSED'].includes(input.status)) {
    throw new BadRequestException('Editable status must be DRAFT, ACTIVE or PAUSED');
  }
  if (!partial) assertVoucherTermsFit(input as CreateVoucherRequest);
}
