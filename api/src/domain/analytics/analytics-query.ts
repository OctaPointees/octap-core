import { BadRequestException } from '@nestjs/common';

/** ISO 8601 date-time with an explicit offset or Z, so the server's time zone never decides. */
const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_WINDOW_MS = 30 * DAY_MS;
/** One row per day comes back, so the window is bounded: a year, plus a day for a leap year. */
const MAX_WINDOW_MS = 366 * DAY_MS;

export function allowOnly(input: Record<string, unknown>, keys: string[]): void {
  const unknown = Object.keys(input).filter((key) => !keys.includes(key));
  if (unknown.length) throw new BadRequestException(`Unsupported query fields: ${unknown.join(', ')}`);
}

export function integer(value: unknown, name: string, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  const parsed = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max)
    throw new BadRequestException(`${name} must be an integer from ${min} to ${max}`);
  return parsed;
}

export function oneOf<T extends string>(value: unknown, name: string, allowed: readonly T[], fallback: T): T {
  if (value === undefined) return fallback;
  const match = allowed.find((candidate) => candidate === value);
  if (match === undefined) throw new BadRequestException(`${name} must be one of ${allowed.join(', ')}`);
  return match;
}

export function parseRange(input: Record<string, unknown>): { from: Date; to: Date } {
  const to = input.to === undefined ? new Date() : parseIso(input.to, 'to');
  const from = input.from === undefined ? new Date(to.getTime() - DEFAULT_WINDOW_MS) : parseIso(input.from, 'from');
  if (from >= to) throw new BadRequestException('from must be before to');
  if (to.getTime() - from.getTime() > MAX_WINDOW_MS)
    throw new BadRequestException('The window can be at most 366 days');
  return { from, to };
}

function parseIso(value: unknown, field: string): Date {
  const date = typeof value === 'string' && ISO_DATE_TIME.test(value) ? new Date(value) : new Date(NaN);
  if (Number.isNaN(date.getTime()))
    throw new BadRequestException(`${field} must be an ISO 8601 date-time with an offset or Z`);
  return date;
}
