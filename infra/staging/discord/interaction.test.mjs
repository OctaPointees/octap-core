// node --test infra/staging/discord/interaction.test.mjs  (OCT-356): what the slash command decides, without AWS or Discord.
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import { allowed, describe, describeCredits, signedByDiscord } from './interaction.mjs';

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
// The raw 32 bytes, as Discord shows the key: the last 32 bytes of the SPKI DER.
const keyHex = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
const now = Date.UTC(2026, 11, 1, 12, 0, 0);
const timestamp = String(now / 1000);
const body = JSON.stringify({ type: 1 });
const signed = (b = body, t = timestamp) => sign(null, Buffer.from(t + b), privateKey).toString('hex');

test('accepts a request Discord signed just now', () => {
  assert.equal(signedByDiscord(body, signed(), timestamp, keyHex, now), true);
});

test('refuses a changed body, another key, a stale or missing signature', () => {
  assert.equal(signedByDiscord('{"type":2}', signed(), timestamp, keyHex, now), false);
  const other = generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' });
  assert.equal(signedByDiscord(body, signed(), timestamp, other.subarray(-32).toString('hex'), now), false);
  const old = String(now / 1000 - 301);
  assert.equal(signedByDiscord(body, signed(body, old), old, keyHex, now), false);
  for (const [signature, time] of [
    [undefined, timestamp],
    [signed(), undefined],
    ['zz', timestamp],
    [signed(), 'yesterday'],
  ])
    assert.equal(signedByDiscord(body, signature, time, keyHex, now), false);
});

test('refuses everything when the public key is missing or malformed', () => {
  for (const key of [undefined, '', 'abc']) assert.equal(signedByDiscord(body, signed(), timestamp, key, now), false);
});

test('lets in a listed user or a member with the listed role, and no one by default', () => {
  const list = { userIds: '111111111111111111,222222222222222222', roleId: '999999999999999999' };
  assert.equal(allowed('222222222222222222', [], list), true);
  assert.equal(allowed('333333333333333333', ['999999999999999999'], list), true);
  assert.equal(allowed('333333333333333333', ['888888888888888888'], list), false);
  assert.equal(allowed('333333333333333333', ['999999999999999999'], {}), false);
  assert.equal(allowed(undefined, [], { userIds: '' }), false);
});

test('says who ran what and where staging is now', () => {
  const status = {
    state: 'stopping',
    database: 'stopping',
    health: 503,
    imageTag: 'a149af7',
    services: [{ name: 'api', running: 0, normal: 1 }],
  };
  const text = describe('stop', '111111111111111111', status);
  assert.match(text, /<@111111111111111111> ran `\/infra stop`: staging is \*\*stopping\*\*/);
  assert.match(text, /api 0\/1/);
  assert.match(text, /takes a few minutes to stop/);
  assert.doesNotMatch(describe('status', '1', { ...status, state: 'running' }), /takes a few minutes/);
});

test('says a start was cancelled by a stop', () => {
  const status = { state: 'stopping', database: 'stopping', health: null, imageTag: 'abc', services: [] };
  assert.match(describe('start', '1', { ...status, cancelled: true }), /this start was cancelled/);
  assert.doesNotMatch(describe('start', '1', status), /cancelled/);
});

test('says how much of the AWS credits is left, and when the free plan ends', () => {
  const plan = {
    accountPlanType: 'FREE',
    accountPlanStatus: 'ACTIVE',
    accountPlanRemainingCredits: { amount: 142.375, unit: 'USD' },
    accountPlanExpirationDate: new Date('2027-06-03T00:00:00Z'),
  };
  assert.equal(describeCredits(plan), 'AWS credits: **$142.38** left, the free plan ends 3 Jun 2027');
  assert.match(describeCredits({ ...plan, accountPlanStatus: 'EXPIRED' }), /\(expired\)$/);
  assert.equal(describeCredits({ accountPlanType: 'PAID' }), 'AWS credits: none, the account is on the paid plan');
  assert.equal(describeCredits({ error: 'no permission' }), "AWS credits: couldn't read them (no permission)");
  assert.equal(describeCredits({ error: 'timed out' }), "AWS credits: couldn't read them (timed out)");
  const status = { state: 'running', database: 'available', health: 200, imageTag: 'abc', services: [] };
  assert.match(describe('status', '1', status, plan), /AWS credits: \*\*\$142\.38\*\* left/);
  assert.doesNotMatch(describe('status', '1', status), /AWS credits/);
});
