import { describe, expect, it, vi } from 'vitest';
import { AssistantUsageService, parseInput } from '#domain/assistant/assistant-usage.service.js';
import type { AssistantUsageRepository } from '#infra/db/repositories/assistant-usage.repository.js';
import { ConsoleAccessError } from '#infra/db/repositories/console-access.js';
import type { ConsoleOrganizationsRepository } from '#infra/db/repositories/console-organizations.repository.js';

const NOW = new Date('2026-12-12T00:00:00Z');
const USER = '33333333-3333-4333-8333-333333333333';

describe('AssistantUsageService', () => {
  it('reads the last 30 days in UTC by default', () => {
    expect(parseInput({}, NOW)).toEqual({
      from: new Date('2026-11-12T00:00:00Z'),
      to: NOW,
      timeZone: 'UTC',
    });
  });

  it('takes a range, a time zone and a user', () => {
    expect(
      parseInput(
        { from: '2026-12-01T00:00:00+07:00', to: '2026-12-08T00:00:00+07:00', timeZone: 'Asia/Saigon', userId: USER },
        NOW,
      ),
    ).toEqual({
      from: new Date('2026-11-30T17:00:00Z'),
      to: new Date('2026-12-07T17:00:00Z'),
      timeZone: 'Asia/Saigon',
      userId: USER,
    });
  });

  it.each([
    [{ limit: '5' }, 'Unsupported query fields: limit'],
    [{ from: '2026-12-01' }, 'from must be an ISO 8601 date-time'],
    [{ from: '2026-12-02T00:00:00Z', to: '2026-12-01T00:00:00Z' }, 'from must be before to'],
    [{ from: '2025-01-01T00:00:00Z', to: '2026-12-01T00:00:00Z' }, 'at most 366 days'],
    [{ timeZone: 'Mars/Olympus' }, 'timeZone must be an IANA time zone'],
    [{ timeZone: '' }, 'timeZone must be an IANA time zone'],
    [{ timeZone: '+07:00' }, 'timeZone must be an IANA time zone'],
    [{ userId: 'nope' }, 'userId must be a UUID'],
  ])('refuses %j', (input, message) => {
    expect(() => parseInput(input, NOW)).toThrow(message);
  });

  it('answers the summary for an Owner, and 403 for anyone else', async () => {
    const figures = {
      totals: { turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, modelCalls: 0, partialTurns: 0 },
      byDay: [],
      byUser: [],
      byModel: [],
    };
    const usage = { summary: vi.fn(async () => figures), record: vi.fn(async () => undefined) };
    const withOwnerAccess = vi.fn(async (_user: string, _org: string, action: (tx: unknown) => Promise<unknown>) =>
      action('tx'),
    );
    const service = new AssistantUsageService(
      usage as unknown as AssistantUsageRepository,
      { withOwnerAccess } as unknown as ConsoleOrganizationsRepository,
    );
    await expect(service.summary('user', 'org', {}, NOW)).resolves.toEqual({
      from: '2026-11-12T00:00:00.000Z',
      to: '2026-12-12T00:00:00.000Z',
      timeZone: 'UTC',
      ...figures,
    });
    expect(usage.summary).toHaveBeenCalledWith('tx', 'org', expect.objectContaining({ timeZone: 'UTC' }));

    withOwnerAccess.mockRejectedValueOnce(new ConsoleAccessError('not an owner'));
    await expect(service.summary('user', 'org', {}, NOW)).rejects.toMatchObject({ status: 403 });
    withOwnerAccess.mockRejectedValueOnce(new Error('database is down'));
    await expect(service.summary('user', 'org', {}, NOW)).rejects.toThrow('database is down');
  });
});
