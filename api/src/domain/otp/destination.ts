import { BadRequestException } from '@nestjs/common';
import type { OneTimeCodeChannel } from '@octap/contracts';

/** An email address, loosely: one `@`, a dot in the domain, no spaces. */
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** E.164: a `+`, then 8 to 15 digits. */
const E164 = /^\+\d{8,15}$/;

/**
 * A destination as codes are kept under: an email address lowercased, a phone number in E.164
 * (`+84912345678`). A Vietnamese number may be written as `0912 345 678`; spaces, dots, dashes and
 * brackets are dropped. So `0912.345.678` and `+84 912 345 678` are the same destination.
 */
export function normalizeDestination(channel: OneTimeCodeChannel, raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) throw new BadRequestException('destination is required');
  const value = raw.trim();
  if (channel === 'EMAIL') {
    const email = value.toLowerCase();
    if (email.length > 254 || !EMAIL.test(email)) throw new BadRequestException('destination must be an email address');
    return email;
  }
  const compact = value.replace(/[\s.\-()]/g, '');
  const phone = compact.startsWith('0') ? `+84${compact.slice(1)}` : compact;
  if (!E164.test(phone))
    throw new BadRequestException('destination must be a phone number, such as 0912 345 678 or +84 912 345 678');
  return phone;
}

export const CHANNELS: readonly OneTimeCodeChannel[] = ['SMS', 'EMAIL'];

export function parseChannel(raw: unknown): OneTimeCodeChannel {
  if (typeof raw !== 'string' || !CHANNELS.includes(raw as OneTimeCodeChannel))
    throw new BadRequestException(`channel must be one of ${CHANNELS.join(', ')}`);
  return raw as OneTimeCodeChannel;
}
