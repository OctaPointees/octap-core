import { describe, expect, it } from 'vitest';
import {
  authorizationDatesProblem,
  authorizedUntil,
  isListedRepresentative,
  latestExpiry,
  vietnamToday,
} from '#infra/db/repositories/authorization-letter.js';

// 2026-12-14 09:00 in Vietnam.
const now = new Date('2026-12-14T02:00:00Z');

describe('authorization letter dates', () => {
  it('takes a letter signed within the last 365 days that has not expired', () => {
    expect(authorizationDatesProblem('2026-12-14', '2026-12-15', now)).toBeNull();
    expect(authorizationDatesProblem('2026-01-10', '2027-01-10', now)).toBeNull();
  });

  it('refuses a letter that runs more than 12 months from signing, a letter with no end date included', () => {
    expect(authorizationDatesProblem('2026-01-10', '2027-01-11', now)).toMatch(/at most 12 months.*2027-01-10/);
    expect(authorizationDatesProblem('2026-12-01', '2099-12-31', now)).toMatch(/at most 12 months/);
  });

  it('ends 12 months later on the same day, or the month’s last day', () => {
    expect(latestExpiry('2026-03-15')).toBe('2027-03-15');
    expect(latestExpiry('2028-02-29')).toBe('2029-02-28');
    expect(latestExpiry('2026-12-31')).toBe('2027-12-31');
  });

  it('refuses a letter signed more than 365 days ago, or after today', () => {
    expect(authorizationDatesProblem('2025-12-13', '2027-01-01', now)).toMatch(/last 365 days/);
    expect(authorizationDatesProblem('2026-12-15', '2027-01-01', now)).toMatch(/after today/);
  });

  it('refuses a letter that expired, or expires today', () => {
    expect(authorizationDatesProblem('2026-06-01', '2026-12-13', now)).toMatch(/expired/);
    expect(authorizationDatesProblem('2026-06-01', '2026-12-14', now)).toMatch(/expired/);
  });

  it('refuses dates that are not real YYYY-MM-DD days', () => {
    for (const [signed, expires] of [
      ['14/12/2026', '2027-01-01'],
      ['2026-02-30', '2027-01-01'],
      ['2026-06-01', ''],
    ])
      expect(authorizationDatesProblem(signed, expires, now)).toMatch(/YYYY-MM-DD/);
  });

  it('counts days in Vietnam time', () => {
    // 2026-12-13 18:00 UTC is already 2026-12-14 in Vietnam.
    expect(vietnamToday(new Date('2026-12-13T18:00:00Z'))).toBe('2026-12-14');
    expect(authorizationDatesProblem('2026-12-14', '2026-12-20', new Date('2026-12-13T18:00:00Z'))).toBeNull();
  });

  it('lasts until the end of its expiry day in Vietnam', () => {
    expect(authorizedUntil('2027-01-31').toISOString()).toBe('2027-01-31T16:59:59.999Z');
  });
});

describe('legal representative names', () => {
  it('matches any of several representatives, as a CCCD prints names', () => {
    const representatives = ['Trần Thị Bình', 'Nguyễn Văn An'];
    expect(isListedRepresentative('NGUYEN VAN  AN', representatives)).toBe(true);
    expect(isListedRepresentative('TRẦN THỊ BÌNH', representatives)).toBe(true);
    expect(isListedRepresentative('Đỗ Văn Đức', ['DO VAN DUC'])).toBe(true);
  });

  it('refuses another name, or none', () => {
    expect(isListedRepresentative('Lê Văn Cường', ['Trần Thị Bình'])).toBe(false);
    expect(isListedRepresentative('', ['Trần Thị Bình'])).toBe(false);
    expect(isListedRepresentative(null, ['Trần Thị Bình'])).toBe(false);
  });
});
