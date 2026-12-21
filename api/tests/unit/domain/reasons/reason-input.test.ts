import { describe, expect, it } from 'vitest';
import { readNote, readReason } from '#domain/reasons/reason-input.js';

const CODES = ['KEY_EXPOSED', 'UNUSUAL_TRAFFIC', 'OTHER'] as const;

describe('readReason', () => {
  it('reads a code from the list and a trimmed note, or none', () => {
    expect(readReason({ reasonCode: 'KEY_EXPOSED' }, CODES)).toEqual({ reasonCode: 'KEY_EXPOSED', note: null });
    expect(readReason({ reasonCode: 'UNUSUAL_TRAFFIC', note: '  spikes at 3am ' }, CODES)).toEqual({
      reasonCode: 'UNUSUAL_TRAFFIC',
      note: 'spikes at 3am',
    });
    expect(readReason({ reasonCode: 'OTHER', note: 'asked by the Owner' }, CODES).note).toBe('asked by the Owner');
  });

  it.each([
    [null],
    [['KEY_EXPOSED']],
    [{}],
    [{ reasonCode: 'NOPE' }],
    [{ reasonCode: 'OTHER' }],
    [{ reasonCode: 'OTHER', note: '   ' }],
    [{ reasonCode: 'KEY_EXPOSED', note: 7 }],
    [{ reasonCode: 'KEY_EXPOSED', note: 'x'.repeat(501) }],
    [{ reasonCode: 'KEY_EXPOSED', reason: 'free text' }],
  ])('refuses %j with 400', (input) => {
    expect(() => readReason(input, CODES)).toThrow(expect.objectContaining({ name: 'BadRequestException' }));
  });

  it('takes the extra fields the action names', () => {
    expect(readReason({ reasonCode: 'KEY_EXPOSED', amount: 1 }, CODES, ['amount']).reasonCode).toBe('KEY_EXPOSED');
  });
});

describe('readNote', () => {
  it('is null when absent or blank, and at most 500 characters', () => {
    expect(readNote(undefined)).toBeNull();
    expect(readNote('  ')).toBeNull();
    expect(readNote('x'.repeat(500))).toHaveLength(500);
    expect(() => readNote('x'.repeat(501))).toThrow();
  });
});
