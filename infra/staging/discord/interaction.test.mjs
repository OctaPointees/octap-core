// node --test infra/staging/discord/interaction.test.mjs  (OCT-356): what the slash command decides, without AWS or Discord.
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import {
  allowed,
  cancelButtonId,
  checkButton,
  deleteButtonId,
  describe,
  describeCredits,
  describePlan,
  previewEmail,
  scriptResult,
  signedByDiscord,
} from './interaction.mjs';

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

// --- /infra delete-account ---------------------------------------------------------------------------

const plan = {
  deleted: false,
  user: { id: 'u1', email: 'ana@example.com', fullName: 'Ana' },
  deleteOrganizations: [
    {
      id: 'o1',
      slug: 'solo',
      name: 'Solo',
      status: 'ACTIVE',
      otherMembers: 1,
      rows: { audit_log: 3, organization_customers: 2 },
    },
  ],
  keepOrganizations: [{ id: 'o2', slug: 'shared', name: 'Shared', role: 'OWNER', otherOwners: 1 }],
  personal: { invitationsToIt: 1, signInCodes: 2, emailsToIt: 0, driveConnectionsElsewhere: 0 },
  files: { identity: 4, exports: 1 },
};

test('the preview lists everything that goes, side by side, and names its account for the button', () => {
  const text = describePlan(plan, '42');
  assert.match(text, /Account: \*\*ana@example\.com\*\*/);
  assert.match(text, /Organization \*\*Solo\*\* \(`solo`, ACTIVE\): 1 other team member\(s\) lose access/);
  assert.match(text, /audit_log 3, organization_customers 2/);
  assert.match(text, /Kept: \*\*Shared\*\* \(`shared`\): only its owner membership goes/);
  assert.match(text, /4 identity file\(s\)/);
  assert.match(text, /cannot be undone/);
  assert.equal(previewEmail(text), 'ana@example.com');
});

test('the outcome says who deleted it, and a file failure', () => {
  const text = describePlan({ ...plan, deleted: true, storedFiles: { error: 'AccessDenied' } }, '42');
  assert.match(text, /^<@42> deleted the account/);
  assert.match(text, /deleting the files failed: AccessDenied/);
  assert.doesNotMatch(text, /cannot be undone/);
});

test("the preview stays under Discord's 2,000 characters", () => {
  const rows = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`table_${i}`, i + 1]));
  const text = describePlan({ ...plan, deleteOrganizations: [{ ...plan.deleteOrganizations[0], rows }] }, '42');
  assert.ok(text.length <= 2000);
  assert.match(text, /cut: run the script/);
});

test('Delete works only for the asker, within 15 minutes, for the email the preview shows', () => {
  const at = 1_800_000_000;
  const id = deleteButtonId('42', 'Ana@Example.com', at);
  assert.ok(id.length <= 100, 'Discord caps a custom_id at 100 characters');
  assert.deepEqual(checkButton(id, '42', 'ana@example.com', at + 60), { ok: true, kind: 'delete' });
  assert.equal(checkButton(id, '43', 'ana@example.com', at + 60).ok, false);
  assert.equal(checkButton(id, '42', 'ben@example.com', at + 60).ok, false);
  assert.equal(checkButton(id, '42', undefined, at + 60).ok, false);
  assert.match(checkButton(id, '42', 'ana@example.com', at + 16 * 60).reason, /15 minutes/);
  assert.deepEqual(checkButton(cancelButtonId('42'), '42', 'ana@example.com'), { ok: true, kind: 'cancel' });
  assert.equal(checkButton(cancelButtonId('42'), '43', 'ana@example.com').ok, false);
  assert.equal(checkButton('something-else', '42', 'ana@example.com').ok, false);
});

test("the script's JSON line is found among the task's logs", () => {
  assert.deepEqual(scriptResult(['booting', '{"ok":true,"deleted":false}', 'bye']), { ok: true, deleted: false });
  assert.deepEqual(scriptResult(['{"ok":false,"error":"No console account has the email x"}']), {
    ok: false,
    error: 'No console account has the email x',
  });
  assert.deepEqual(scriptResult(['{not json', '{"level":"info"}']), {
    ok: false,
    error: 'the script printed no result',
  });
});
