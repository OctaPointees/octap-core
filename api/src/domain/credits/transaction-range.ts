import { BadRequestException } from '@nestjs/common';

const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/;

/** A time window on a points history: `from` included, `to` excluded, either one optional. */
export interface TransactionRange {
  from?: Date;
  to?: Date;
}

/**
 * Reads `from` and `to` from a history query: ISO 8601 date-times with an offset or Z, as the
 * analytics summary takes them. Absent or empty means no bound. Throws 400 on a malformed value or
 * when `from` is not before `to`.
 */
export function parseTransactionRange(query: { from?: unknown; to?: unknown }): TransactionRange {
  const from = parseBound(query.from, 'from');
  const to = parseBound(query.to, 'to');
  if (from && to && from >= to) throw new BadRequestException('from must be before to');
  return { ...(from ? { from } : {}), ...(to ? { to } : {}) };
}

function parseBound(value: unknown, field: string): Date | undefined {
  if (value === undefined || value === '') return undefined;
  const date = typeof value === 'string' && ISO_DATE_TIME.test(value) ? new Date(value) : new Date(NaN);
  if (Number.isNaN(date.getTime()))
    throw new BadRequestException(`${field} must be an ISO 8601 date-time with an offset or Z`);
  return date;
}
