import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import {
  ASSISTANT_USAGE_DEFAULT_RANGE_DAYS,
  ASSISTANT_USAGE_MAX_RANGE_DAYS,
  type AssistantUsageRecord,
  type AssistantUsageSummary,
} from '@octap/contracts';
import {
  AssistantUsageRepository,
  type AssistantUsageRange,
} from '#infra/db/repositories/assistant-usage.repository.js';
import { ConsoleAccessError } from '#infra/db/repositories/console-access.js';
import { ConsoleOrganizationsRepository } from '#infra/db/repositories/console-organizations.repository.js';

const DAY_MS = 86_400_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/;
const KEYS = ['from', 'to', 'timeZone', 'userId'];

/**
 * Dashboard assistant token usage. `AssistantService` records each turn that reached the model; an
 * Owner reads the organization's summary, like the MCP tool call trail.
 */
@Injectable()
export class AssistantUsageService {
  constructor(
    private readonly usage: AssistantUsageRepository,
    private readonly organizations: ConsoleOrganizationsRepository,
  ) {}

  record(entry: AssistantUsageRecord): Promise<void> {
    return this.usage.record(entry);
  }

  /** Refuses a new question with 402 once the license month's AI token allowance is used up. */
  requireTokensLeft(organizationId: string): Promise<void> {
    return this.usage.requireTokensLeft(organizationId);
  }

  async summary(
    userId: string,
    organizationId: string,
    input: Record<string, unknown>,
    now = new Date(),
  ): Promise<AssistantUsageSummary> {
    const range = parseInput(input, now);
    try {
      const summary = await this.organizations.withOwnerAccess(userId, organizationId, (tx) =>
        this.usage.summary(tx, organizationId, range),
      );
      return {
        from: range.from.toISOString(),
        to: range.to.toISOString(),
        timeZone: range.timeZone,
        ...summary,
      };
    } catch (error) {
      if (error instanceof ConsoleAccessError)
        throw new ForbiddenException('Only the active Owner of an active organization can read its assistant usage');
      throw error;
    }
  }
}

export function parseInput(input: Record<string, unknown>, now: Date): AssistantUsageRange {
  const unknown = Object.keys(input).filter((key) => !KEYS.includes(key));
  if (unknown.length) throw new BadRequestException(`Unsupported query fields: ${unknown.join(', ')}`);
  const to = readDate(input, 'to') ?? now;
  const from = readDate(input, 'from') ?? new Date(to.getTime() - ASSISTANT_USAGE_DEFAULT_RANGE_DAYS * DAY_MS);
  if (from >= to) throw new BadRequestException('from must be before to');
  if (to.getTime() - from.getTime() > ASSISTANT_USAGE_MAX_RANGE_DAYS * DAY_MS)
    throw new BadRequestException(`The range may cover at most ${ASSISTANT_USAGE_MAX_RANGE_DAYS} days`);
  const range: AssistantUsageRange = { from, to, timeZone: readTimeZone(input.timeZone) };
  if (input.userId !== undefined) {
    if (typeof input.userId !== 'string' || !UUID.test(input.userId))
      throw new BadRequestException('userId must be a UUID');
    range.userId = input.userId.toLowerCase();
  }
  return range;
}

function readDate(input: Record<string, unknown>, key: 'from' | 'to'): Date | undefined {
  const value = input[key];
  if (value === undefined) return undefined;
  const date = typeof value === 'string' && ISO_DATE_TIME.test(value) ? new Date(value) : new Date(NaN);
  if (Number.isNaN(date.getTime()))
    throw new BadRequestException(`${key} must be an ISO 8601 date-time with an offset or Z`);
  return date;
}

/** An IANA name: `UTC`, `Area/City`, `Etc/GMT+7`. Offsets such as `+07:00` don't match. */
const IANA_NAME = /^[A-Za-z][A-Za-z0-9_-]*(\/[A-Za-z0-9_+-]+)*$/;

/**
 * An IANA time zone, kept as the caller wrote it, or UTC when none is given. `Intl` must know it,
 * but its own name isn't used: ICU versions differ on which of two aliases is the main one
 * (Asia/Ho_Chi_Minh or Asia/Saigon), and Postgres knows both. Offsets are refused, since Postgres
 * reads `+07:00` as seven hours behind UTC.
 */
function readTimeZone(value: unknown): string {
  if (value === undefined) return 'UTC';
  if (typeof value === 'string' && value.length <= 64 && IANA_NAME.test(value.trim())) {
    const name = value.trim();
    try {
      new Intl.DateTimeFormat('en-GB', { timeZone: name });
      return name;
    } catch {
      // Falls through to the error below.
    }
  }
  throw new BadRequestException('timeZone must be an IANA time zone, e.g. Asia/Ho_Chi_Minh');
}
