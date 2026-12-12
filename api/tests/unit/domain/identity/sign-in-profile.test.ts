import { BadRequestException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { customerProfile, profileFieldsOf, signInProfileFields } from '#domain/identity/sign-in-profile.js';

const TODAY = new Date('2026-12-12T08:00:00Z');
const ALL = ['DATE_OF_BIRTH', 'GENDER', 'ADDRESS'] as const;

describe('signInProfileFields', () => {
  it("keeps known fields once each, in the page's order", () => {
    expect(signInProfileFields(['ADDRESS', 'DATE_OF_BIRTH', 'ADDRESS'])).toEqual(['DATE_OF_BIRTH', 'ADDRESS']);
    expect(signInProfileFields([])).toEqual([]);
  });

  it('refuses anything else', () => {
    for (const value of [undefined, 'GENDER', [1], ['SHOE_SIZE']])
      expect(() => signInProfileFields(value)).toThrow(BadRequestException);
  });
});

describe('customerProfile', () => {
  it('keeps what was given, tidied, and leaves out what was left empty', () => {
    expect(
      customerProfile({ dateOfBirth: ' 1995-08-24 ', gender: 'OTHER', address: '  12  Lê Lợi,\tQ1 ' }, ALL, TODAY),
    ).toEqual({ dateOfBirth: '1995-08-24', gender: 'OTHER', address: '12 Lê Lợi, Q1' });
    expect(customerProfile({ dateOfBirth: '', gender: null, address: '   ' }, ALL, TODAY)).toEqual({});
    expect(customerProfile({}, [], TODAY)).toEqual({});
  });

  it('refuses a detail the business does not ask for, even a valid one', () => {
    expect(() => customerProfile({ gender: 'MALE' }, ['DATE_OF_BIRTH'], TODAY)).toThrow(/doesn't ask for GENDER/);
  });

  it('takes a real date from 1900 up to today', () => {
    expect(customerProfile({ dateOfBirth: '2026-12-12' }, ALL, TODAY)).toEqual({ dateOfBirth: '2026-12-12' });
    expect(customerProfile({ dateOfBirth: '1900-01-01' }, ALL, TODAY)).toEqual({ dateOfBirth: '1900-01-01' });
    for (const dateOfBirth of ['2026-12-13', '1899-12-31', '1995-02-30', '24/08/1995', '1995-8-24', 19950824])
      expect(() => customerProfile({ dateOfBirth }, ALL, TODAY)).toThrow(BadRequestException);
  });

  it('takes only the listed genders, and an address up to 200 characters with no control characters', () => {
    expect(() => customerProfile({ gender: 'male' }, ALL, TODAY)).toThrow(BadRequestException);
    expect(customerProfile({ address: 'a'.repeat(200) }, ALL, TODAY).address).toHaveLength(200);
    expect(() => customerProfile({ address: 'a'.repeat(201) }, ALL, TODAY)).toThrow(BadRequestException);
    expect(() => customerProfile({ address: 'one\u0000two' }, ALL, TODAY)).toThrow(BadRequestException);
    expect(() => customerProfile({ address: 42 }, ALL, TODAY)).toThrow(BadRequestException);
  });
});

describe('profileFieldsOf', () => {
  it('names the details a profile holds: what the customer shares with the business', () => {
    expect(profileFieldsOf({ address: 'x', dateOfBirth: '1990-01-01' })).toEqual(['DATE_OF_BIRTH', 'ADDRESS']);
    expect(profileFieldsOf({})).toEqual([]);
  });
});
