import { describe, expect, it } from 'vitest';
import { isListedRepresentative } from '#infra/db/repositories/representative-names.js';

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
