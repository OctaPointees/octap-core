import { describe, expect, it } from 'vitest';
import { canonicalOrigin, signInOrigins } from '#domain/identity/sign-in-origins.js';

describe('sign-in origins', () => {
  it.each([
    ['https://shop.example', 'https://shop.example'],
    ['https://shop.example/', 'https://shop.example'],
    ['https://shop.example:8443', 'https://shop.example:8443'],
    ['http://localhost:3000', 'http://localhost:3000'],
    ['http://127.0.0.1:5173', 'http://127.0.0.1:5173'],
  ])('accepts %s', (input, expected) => {
    expect(canonicalOrigin(input)).toBe(expected);
  });

  it.each([
    'http://shop.example',
    'https://shop.example/path',
    'https://shop.example?x=1',
    'https://user@shop.example',
    'https://SHOP.example',
    'javascript:alert(1)',
    'file:///etc/passwd',
    '',
    42,
  ])('refuses %s', (input) => {
    expect(canonicalOrigin(input)).toBeUndefined();
  });

  it('drops duplicates, and refuses a list too long or with one bad entry', () => {
    expect(signInOrigins(['https://a.example', 'https://a.example/'])).toEqual(['https://a.example']);
    expect(() => signInOrigins(Array.from({ length: 21 }, (_, i) => `https://s${i}.example`))).toThrow(/up to 20/);
    expect(() => signInOrigins(['https://a.example', 'http://b.example'])).toThrow(/not an origin/);
    expect(() => signInOrigins('https://a.example')).toThrow(/list/);
  });
});
