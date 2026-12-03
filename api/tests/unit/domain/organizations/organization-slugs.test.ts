import { describe, expect, it } from 'vitest';
import {
  RESERVED_SLUGS,
  SLUG_MAX_LENGTH,
  normalizeSlug,
  slugCandidates,
  slugFromName,
  slugProblem,
} from '@octap/contracts';

/** OCT-367: one set of slug rules for the application, the resolve route, the check and a rename. */
describe('organization slugs', () => {
  it('normalizes by trimming and lowercasing', () => {
    expect(normalizeSlug('  My-Shop ')).toBe('my-shop');
  });

  it('accepts 3–48 lowercase letters, digits and single hyphens', () => {
    for (const slug of ['abc', 'my-shop', 'shop-24h', 'a1b', 'x'.repeat(SLUG_MAX_LENGTH)])
      expect(slugProblem(slug)).toBeNull();
  });

  it('refuses short, long, doubled or edge hyphens, and other characters', () => {
    for (const slug of [
      'ab',
      'x'.repeat(SLUG_MAX_LENGTH + 1),
      'my--shop',
      '-shop',
      'shop-',
      'my_shop',
      'cà-phê',
      'My-Shop',
      '',
    ])
      expect([slug, slugProblem(slug)]).toEqual([slug, 'INVALID']);
  });

  it('refuses every reserved word, including the routes Core and the web use', () => {
    for (const slug of [
      'admin',
      'api',
      'app',
      'auth',
      'console',
      'docs',
      'help',
      'mcp',
      'orgs',
      'status',
      'support',
      'www',
    ])
      expect(RESERVED_SLUGS).toContain(slug);
    // `v1` is too short to be a slug anyway; the rest are refused as reserved.
    for (const slug of RESERVED_SLUGS.filter((s) => s.length >= 3)) expect(slugProblem(slug)).toBe('RESERVED');
  });

  it('turns a Vietnamese business name into a slug', () => {
    expect(slugFromName('Cà Phê Sữa Đá')).toBe('ca-phe-sua-da');
    expect(slugFromName('  Tiệm Bánh Mì  #1 ')).toBe('tiem-banh-mi-1');
    expect(slugFromName('Đồng Hồ')).toBe('dong-ho');
    expect(slugFromName('!!')).toBeNull();
    expect(slugFromName('x'.repeat(60))).toHaveLength(SLUG_MAX_LENGTH);
  });

  it('offers the plain slug first, then suffixed variants that still fit, all valid', () => {
    expect(slugCandidates('Cà Phê Sữa Đá', ['2', 'ab12'])).toEqual([
      'ca-phe-sua-da',
      'ca-phe-sua-da-2',
      'ca-phe-sua-da-ab12',
    ]);
    const long = slugCandidates('word '.repeat(20), ['2']);
    for (const slug of long) expect(slugProblem(slug)).toBeNull();
    expect(slugCandidates('Admin', ['2'])).toEqual(['admin-2']);
    expect(slugCandidates('!!', ['2'])).toEqual([]);
  });
});
