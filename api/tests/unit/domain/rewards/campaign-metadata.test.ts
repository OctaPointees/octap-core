import { describe, expect, it } from 'vitest';
import { metadataOf, parseCreate, parseUpdate } from '#domain/rewards/campaigns.service.js';

const now = Date.parse('2026-12-22T00:00:00.000Z');
const window = { startsAt: '2026-12-23T00:00:00.000Z', endsAt: '2026-12-30T00:00:00.000Z' };

describe("campaign metadata: the store's own labels", () => {
  it('defaults to none and keeps what is sent', () => {
    expect(parseCreate({ name: 'Tết', ...window }, now).metadata).toEqual({});
    expect(
      parseCreate({ name: 'Tết', ...window, metadata: { segment: 'gold', min_order: '200000' } }, now).metadata,
    ).toEqual({
      segment: 'gold',
      min_order: '200000',
    });
  });

  it('is replaced whole by an edit, and {} clears it', () => {
    expect(parseUpdate({ metadata: {} }, now)).toEqual({ metadata: {} });
    expect(parseUpdate({ metadata: { 'pos.branch': 'Q1' } }, now)).toEqual({ metadata: { 'pos.branch': 'Q1' } });
  });

  it('refuses what is not an object of short string values', () => {
    for (const bad of [
      null,
      [],
      'gold',
      { tier: 2 },
      { tier: null },
      { tier: { nested: 'x' } },
      { tier: 'x'.repeat(501) },
    ])
      expect(() => metadataOf(bad)).toThrow(/metadata/);
  });

  it('refuses keys outside letters, digits, _, - and ., or longer than 40', () => {
    for (const key of ['', 'has space', 'tiếng', 'a/b', 'k'.repeat(41)])
      expect(() => metadataOf({ [key]: 'x' })).toThrow(/key/);
    expect(metadataOf({ ['k'.repeat(40)]: 'x', 'a-b_c.d': '' })).toEqual({ ['k'.repeat(40)]: 'x', 'a-b_c.d': '' });
  });

  it('refuses keys that would set an object prototype in a client', () => {
    for (const key of ['__proto__', 'constructor', 'prototype'])
      expect(() => metadataOf(JSON.parse(`{"${key}": "x"}`))).toThrow(/reserved/);
  });

  it('takes at most 20 keys', () => {
    const keys = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, 'x']));
    expect(Object.keys(metadataOf(keys(20)))).toHaveLength(20);
    expect(() => metadataOf(keys(21))).toThrow(/at most 20 keys/);
  });
});
