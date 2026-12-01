import { describe, expect, it } from 'vitest';
import { BOM, csvLine, inTimeZone } from '#domain/exports/csv.js';

const HCM = 'Asia/Ho_Chi_Minh';

describe('csvLine', () => {
  it('quotes only what needs it, doubling quotes, and ends lines with CRLF', () => {
    expect(csvLine(['plain', 'a,b', 'say "hi"', 'two\nlines', null, undefined, ''], HCM)).toBe(
      'plain,"a,b","say ""hi""","two\nlines",,,\r\n',
    );
  });

  it('keeps spreadsheet formulas from running, but leaves numbers alone', () => {
    expect(csvLine(['=HYPERLINK("x")', '+1', '-2', '@SUM(A1)', '\tx', '\rx'], HCM)).toBe(
      `"'=HYPERLINK(""x"")",'+1,'-2,'@SUM(A1),'\tx,"'\rx"\r\n`,
    );
    expect(csvLine([-5, 0, 12.5, Number.NaN], HCM)).toBe('-5,0,12.5,\r\n');
  });

  it("writes dates in the organization's time zone", () => {
    expect(csvLine([new Date('2026-11-29T03:15:00.000Z')], HCM)).toBe('2026-11-29T10:15:00+07:00\r\n');
  });

  it('starts files with a byte order mark', () => {
    expect(BOM).toBe('\uFEFF');
  });
});

describe('inTimeZone', () => {
  it('handles offsets east, west, by the half hour and across midnight', () => {
    const at = new Date('2026-11-29T20:30:45.900Z');
    expect(inTimeZone(at, 'UTC')).toBe('2026-11-29T20:30:45+00:00');
    expect(inTimeZone(at, HCM)).toBe('2026-11-30T03:30:45+07:00');
    expect(inTimeZone(at, 'Asia/Kolkata')).toBe('2026-11-30T02:00:45+05:30');
    expect(inTimeZone(at, 'America/New_York')).toBe('2026-11-29T15:30:45-05:00');
  });
});
