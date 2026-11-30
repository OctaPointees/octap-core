import { describe, expect, it, vi } from 'vitest';
import type { Redis } from 'ioredis';
import {
  MAX_RESULT_CHARS,
  MAX_RESULTS_CHARS,
  RESULTS_TTL_SECONDS,
  describeResults,
  loadResults,
  mergeResults,
  resultsKey,
  saveResults,
  type ResultsScope,
  type ToolResult,
} from '#domain/assistant/tool-results.js';

const scope: ResultsScope = {
  userId: 'user-1',
  organizationId: 'org-1',
  persona: 'BUSINESS_OWNER',
  session: '2026-11-30T10:00:00.000Z',
  chatId: 'chat-1',
};
const result = (tool: string, output = '{}', input = '{}', at = 0): ToolResult => ({ tool, input, output, at });

describe('assistant tool results (OCT-382)', () => {
  it('keeps every user, organization, persona, sign-in and chat apart', () => {
    const others: Partial<ResultsScope>[] = [
      { userId: 'user-2' },
      { organizationId: 'org-2' },
      { persona: 'BUSINESS_DEVELOPER' },
      { session: '2026-11-30T11:00:00.000Z' },
      { chatId: 'chat-2' },
    ];
    const keys = [scope, ...others.map((other) => ({ ...scope, ...other }))].map(resultsKey);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('replaces a repeated read, and keeps the newest that fit', () => {
    expect(mergeResults([result('get_budget', 'old')], [result('get_budget', 'new')])).toEqual([
      result('get_budget', 'new'),
    ]);
    // Another input is another read.
    expect(mergeResults([result('get_member', 'a', '1')], [result('get_member', 'b', '2')])).toHaveLength(2);
    expect(mergeResults([], [result('list_vouchers', 'x'.repeat(MAX_RESULT_CHARS))])).toEqual([]);

    const size = 6_000;
    const many = ['a', 'b', 'c', 'd', 'e'].map((tool) => result(tool, 'x'.repeat(size)));
    const kept = mergeResults(many.slice(0, 3), many.slice(3));
    expect(kept.map(({ tool }) => tool)).toEqual(['c', 'd', 'e']);
    expect(kept.length * size).toBeLessThanOrEqual(MAX_RESULTS_CHARS);
  });

  it('tells the model how old each result is, and nothing that expired', () => {
    const now = 10 * 3_600_000;
    const described: unknown = JSON.parse(
      describeResults(
        [
          result('get_budget', '{"left":5}', '{}', now - 3 * 60_000),
          result('get_program', '{}', '{}', now - (RESULTS_TTL_SECONDS + 1) * 1000),
        ],
        now,
      ),
    );
    expect(described).toEqual([{ tool: 'get_budget', input: '{}', readMinutesAgo: 3, output: '{"left":5}' }]);
  });

  it('expires what it keeps, and only means a repeated read when Redis fails', async () => {
    const redis = { get: vi.fn(async () => 'not json'), set: vi.fn(async () => 'OK') };
    expect(await loadResults(redis as unknown as Redis, scope)).toEqual([]);
    await saveResults(redis as unknown as Redis, scope, [], [result('get_budget')]);
    expect(redis.set).toHaveBeenCalledWith(resultsKey(scope), expect.any(String), 'EX', RESULTS_TTL_SECONDS);
    redis.set.mockClear();
    await saveResults(redis as unknown as Redis, scope, [result('get_budget')], []);
    expect(redis.set).not.toHaveBeenCalled();

    const down = {
      get: vi.fn(async () => Promise.reject(new Error('down'))),
      set: vi.fn(async () => Promise.reject(new Error('down'))),
    };
    expect(await loadResults(down as unknown as Redis, scope)).toEqual([]);
    await expect(saveResults(down as unknown as Redis, scope, [], [result('get_budget')])).resolves.toBeUndefined();
  });
});
