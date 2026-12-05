// What the Discord slash command (index.mjs) decides, kept apart from AWS so it can be tested without it.
import { createPublicKey, verify } from 'node:crypto';

/** A signed request older than this is refused, so a captured one can't be replayed later. */
const MAX_AGE_SECONDS = 300;

/**
 * Discord's Ed25519 signature over the timestamp and the raw body, checked with the application's
 * public key (64 hex characters), and a recent timestamp.
 */
export function signedByDiscord(body, signature, timestamp, publicKeyHex, now = Date.now()) {
  if (!signature || !timestamp || !/^[0-9a-f]{128}$/i.test(signature) || !/^\d+$/.test(timestamp)) return false;
  if (Math.abs(now / 1000 - Number(timestamp)) > MAX_AGE_SECONDS) return false;
  try {
    return verify(null, Buffer.from(timestamp + body), publicKey(publicKeyHex), Buffer.from(signature, 'hex'));
  } catch {
    return false;
  }
}

const keys = new Map();
/** The raw 32-byte Ed25519 key, wrapped as the SPKI DER that node:crypto reads. */
function publicKey(hex) {
  if (!/^[0-9a-f]{64}$/i.test(hex ?? '')) throw new Error('DISCORD_PUBLIC_KEY must be 64 hex characters');
  if (!keys.has(hex))
    keys.set(
      hex,
      createPublicKey({
        key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(hex, 'hex')]),
        format: 'der',
        type: 'spki',
      }),
    );
  return keys.get(hex);
}

/** A listed user, or a member holding the listed role (comma-separated ids, as the Lambda gets them). */
export function allowed(userId, roles, { userIds = '', roleId = '' } = {}) {
  const users = userIds.split(',').filter(Boolean);
  return Boolean(userId && users.includes(userId)) || Boolean(roleId && roles.includes(roleId));
}

const STATE_ICON = { running: '🟢', stopped: '⚫', starting: '🟡', stopping: '🟡', 'half up': '🟠' };

/**
 * The reply once the power Lambda has answered: who ran what, where staging is now, and the AWS
 * credits left (`credits`, from `GetAccountPlanState`; left out when not given).
 */
export function describe(action, userId, status, credits) {
  const lines = [
    `<@${userId}> ran \`/infra ${action}\`: staging is **${status.state}** ${STATE_ICON[status.state] ?? ''}`.trim(),
    `Database ${status.database}, /health ${status.health ?? 'no answer'}, image \`${status.imageTag ?? 'unknown'}\``,
    `Services: ${status.services.map((s) => `${s.name} ${s.running}/${s.normal}`).join(', ')}`,
  ];
  if (credits !== undefined) lines.push(describeCredits(credits));
  if (status.cancelled) lines.push('Someone ran `/infra stop` meanwhile, so this start was cancelled.');
  if (action === 'stop' && status.state !== 'stopped')
    lines.push('The database takes a few minutes to stop: run `/infra status` to check.');
  return lines.join('\n');
}

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const day = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

/**
 * The AWS account's credits, from the Free Tier API's `GetAccountPlanState`: what is left of the free
 * plan's credits and when the plan ends. `{ error }` when it couldn't be read, which never fails the reply.
 */
export function describeCredits(plan) {
  if (!plan || plan.error) return `AWS credits: couldn't read them${plan?.error ? ` (${plan.error})` : ''}`;
  if (plan.accountPlanType !== 'FREE') return 'AWS credits: none, the account is on the paid plan';
  const left = plan.accountPlanRemainingCredits;
  const amount =
    left?.amount === undefined
      ? 'unknown'
      : left.unit === 'USD' || !left.unit
        ? usd.format(left.amount)
        : `${left.amount} ${left.unit}`;
  const ends = plan.accountPlanExpirationDate
    ? `, the free plan ends ${day.format(new Date(plan.accountPlanExpirationDate))}`
    : '';
  const status =
    plan.accountPlanStatus && plan.accountPlanStatus !== 'ACTIVE' ? ` (${plan.accountPlanStatus.toLowerCase()})` : '';
  return `AWS credits: **${amount}** left${ends}${status}`;
}
