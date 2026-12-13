import { BadRequestException, ConflictException } from '@nestjs/common';
import type { CodeTarget } from '#domain/otp/one-time-codes.service.js';
import { normalizeDestination } from '#domain/otp/destination.js';

/** A Vietnamese mobile number in E.164: `+84`, then 9 digits starting 3, 5, 7, 8 or 9. */
const VIETNAM_MOBILE = /^\+84[35789]\d{8}$/;

/**
 * A customer's phone number as Core keeps it (OCT-280): Vietnamese mobile numbers only for now, as
 * `+84…`. `0912 345 678` and `+84 912 345 678` are the same number.
 */
export function customerPhoneNumber(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) throw new BadRequestException('phoneNumber is required');
  let phone: string;
  try {
    phone = normalizeDestination('SMS', raw);
  } catch {
    phone = '';
  }
  if (!VIETNAM_MOBILE.test(phone))
    throw new BadRequestException('Enter a Vietnamese mobile number, such as 0912 345 678.');
  return phone;
}

/** The customer must agree, each time they submit a number, to give it (and their details) to the business. */
export function requireConsent(consent: unknown): void {
  if (consent !== true) throw new BadRequestException('Agree to share this information with the business to continue.');
}

/** The code is for this number, to verify it. */
export const phoneTarget = (phoneNumber: string): CodeTarget => ({
  channel: 'SMS',
  destination: phoneNumber,
  purpose: 'PHONE_VERIFY',
});

/**
 * A console user's code for their own number (onboarding): its own purpose, bound to the account, so
 * a code asked for a customer's number, or for another account, never verifies it.
 */
export const consolePhoneTarget = (phoneNumber: string, userId: string): CodeTarget => ({
  channel: 'SMS',
  destination: phoneNumber,
  purpose: 'CONSOLE_PHONE_VERIFY',
  scope: userId,
});

export const phoneTaken = () =>
  new ConflictException('This phone number belongs to another member here. Use a different number.');

/** Wrong, expired, used, replaced or locked: the customer is not told which. */
export const wrongCode = () =>
  new BadRequestException('That code is wrong or has expired. Check it, or ask for a new code.');
