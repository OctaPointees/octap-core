import { describe, expect, it } from 'vitest';
import { isoAtOffset, isoInZone } from '../src/tool-kit.js';

const at = Date.parse('2026-12-24T18:35:20.500Z');

describe('times the tools return', () => {
  it('writes an instant at an offset, on that side of midnight', () => {
    expect(isoAtOffset(at, '+07:00')).toBe('2026-12-25T01:35:20+07:00');
    expect(isoAtOffset(at, '-03:30')).toBe('2026-12-24T15:05:20-03:30');
    expect(isoAtOffset(at, 'Z')).toBe('2026-12-24T18:35:20Z');
  });

  it('writes an instant in a time zone, or in UTC when there is none it knows', () => {
    expect(isoInZone(at, 'Asia/Ho_Chi_Minh')).toBe('2026-12-25T01:35:20+07:00');
    expect(isoInZone(at, 'UTC')).toBe('2026-12-24T18:35:20Z');
    expect(isoInZone(at, null)).toBe('2026-12-24T18:35:20Z');
    expect(isoInZone(at, 'Not/AZone')).toBe('2026-12-24T18:35:20Z');
  });
});
