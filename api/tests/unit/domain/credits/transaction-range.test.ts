import { BadRequestException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { parseTransactionRange } from '#domain/credits/transaction-range.js';

describe('parseTransactionRange', () => {
  it('reads either bound, both, or none', () => {
    expect(parseTransactionRange({})).toEqual({});
    expect(parseTransactionRange({ from: '', to: '' })).toEqual({});
    expect(parseTransactionRange({ from: '2026-11-02T00:00:00Z' })).toEqual({ from: new Date('2026-11-02T00:00:00Z') });
    expect(parseTransactionRange({ from: '2026-11-02T07:00:00+07:00', to: '2026-11-03T00:00:00.5Z' })).toEqual({
      from: new Date('2026-11-02T00:00:00Z'),
      to: new Date('2026-11-03T00:00:00.500Z'),
    });
  });

  it('refuses a value without a time zone, a non-date, or from not before to', () => {
    for (const query of [
      { from: '2026-11-02' },
      { from: '2026-11-02T00:00:00' },
      { to: 'yesterday' },
      { to: 1_700_000_000 },
      { from: '2026-11-03T00:00:00Z', to: '2026-11-02T00:00:00Z' },
      { from: '2026-11-02T00:00:00Z', to: '2026-11-02T00:00:00Z' },
    ])
      expect(() => parseTransactionRange(query)).toThrow(BadRequestException);
  });
});
