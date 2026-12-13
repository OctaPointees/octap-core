import { BadRequestException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { customerProfile, marketingChannelsOf, signInProfileFields } from '#domain/identity/sign-in-profile.js';

const TODAY = new Date('2026-12-12T08:00:00Z');
const ALL = [
  'DATE_OF_BIRTH',
  'GENDER',
  'ADDRESS',
  'OCCUPATION',
  'MONTHLY_INCOME',
  'MARITAL_STATUS',
  'MARKETING_EMAIL',
  'MARKETING_SMS',
  'MARKETING_ZALO',
] as const;

describe('signInProfileFields', () => {
  it("keeps known fields once each, in the page's order", () => {
    expect(signInProfileFields(['ADDRESS', 'DATE_OF_BIRTH', 'ADDRESS'])).toEqual(['DATE_OF_BIRTH', 'ADDRESS']);
    expect(signInProfileFields([])).toEqual([]);
    expect(signInProfileFields(['MARITAL_STATUS', 'GENDER', 'OCCUPATION', 'MONTHLY_INCOME'])).toEqual([
      'GENDER',
      'OCCUPATION',
      'MONTHLY_INCOME',
      'MARITAL_STATUS',
    ]);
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

  it('takes an occupation up to 100 characters, tidied, with no control characters', () => {
    expect(customerProfile({ occupation: '  Kỹ sư   phần mềm ' }, ALL, TODAY)).toEqual({
      occupation: 'Kỹ sư phần mềm',
    });
    expect(customerProfile({ occupation: 'a'.repeat(100) }, ALL, TODAY).occupation).toHaveLength(100);
    for (const occupation of ['a'.repeat(101), 'one\u0000two', 42])
      expect(() => customerProfile({ occupation }, ALL, TODAY)).toThrow(BadRequestException);
  });

  it('takes only the listed income bands and marital statuses, and leaves out an empty one', () => {
    expect(customerProfile({ monthlyIncome: 'UNDER_5M', maritalStatus: 'WIDOWED' }, ALL, TODAY)).toEqual({
      monthlyIncome: 'UNDER_5M',
      maritalStatus: 'WIDOWED',
    });
    expect(customerProfile({ monthlyIncome: '', maritalStatus: null }, ALL, TODAY)).toEqual({});
    for (const details of [{ monthlyIncome: '5000000' }, { monthlyIncome: 'under_5m' }, { maritalStatus: 'ENGAGED' }])
      expect(() => customerProfile(details, ALL, TODAY)).toThrow(BadRequestException);
    expect(() => customerProfile({ maritalStatus: 'SINGLE' }, ['GENDER'], TODAY)).toThrow(
      /doesn't ask for MARITAL_STATUS/,
    );
  });

  it('keeps the channels the customer ticked; an unticked box says nothing', () => {
    expect(customerProfile({ marketingZalo: true, marketingEmail: true, marketingSms: false }, ALL, TODAY)).toEqual({
      marketing: ['EMAIL', 'ZALO'],
    });
    expect(customerProfile({ marketingEmail: false, marketingSms: null }, ['GENDER'], TODAY)).toEqual({});
  });

  it('refuses a ticked channel the business does not ask about, and anything but true or false', () => {
    expect(() => customerProfile({ marketingSms: true }, ['MARKETING_EMAIL'], TODAY)).toThrow(
      /doesn't ask for MARKETING_SMS/,
    );
    for (const value of ['true', 1, 'yes'])
      expect(() => customerProfile({ marketingEmail: value }, ALL, TODAY)).toThrow(
        /marketingEmail must be true or false/,
      );
  });
});

describe('marketingChannelsOf', () => {
  it("names the channels a business's sign-in fields ask about, in the page's order", () => {
    expect(marketingChannelsOf(['MARKETING_ZALO', 'GENDER', 'MARKETING_EMAIL'])).toEqual(['EMAIL', 'ZALO']);
    expect(marketingChannelsOf(['GENDER'])).toEqual([]);
  });
});
