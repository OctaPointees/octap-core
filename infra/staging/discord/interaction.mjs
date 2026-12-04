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

/** The reply once the power Lambda has answered: who ran what, and where staging is now. */
export function describe(action, userId, status) {
  const lines = [
    `<@${userId}> ran \`/infra ${action}\`: staging is **${status.state}** ${STATE_ICON[status.state] ?? ''}`.trim(),
    `Database ${status.database}, /health ${status.health ?? 'no answer'}, image \`${status.imageTag ?? 'unknown'}\``,
    `Services: ${status.services.map((s) => `${s.name} ${s.running}/${s.normal}`).join(', ')}`,
  ];
  if (status.cancelled) lines.push('Someone ran `/infra stop` meanwhile, so this start was cancelled.');
  if (action === 'stop' && status.state !== 'stopped')
    lines.push('The database takes a few minutes to stop: run `/infra status` to check.');
  return lines.join('\n');
}
