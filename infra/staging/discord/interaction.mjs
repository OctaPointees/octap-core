// What the Discord slash command (index.mjs) decides, kept apart from AWS so it can be tested without it.
import { createHash, createPublicKey, verify } from 'node:crypto';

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

// --- /infra delete-account ------------------------------------------------------------------------

export const EMAIL = /^[^\s@]+@[^\s@]+$/;
/** The Delete button works this long after the preview, like the interaction token that edits it. */
export const DELETE_BUTTON_SECONDS = 15 * 60;
const DISCORD_LIMIT = 1900;

/** Who asked, a short hash of the email and when: the email itself is too long for a button's id. */
export function deleteButtonId(userId, email, nowSeconds = Math.floor(Date.now() / 1000)) {
  return `infra-delete:${userId}:${emailHash(email)}:${nowSeconds}`;
}
export function cancelButtonId(userId) {
  return `infra-cancel:${userId}`;
}

export function emailHash(email) {
  return createHash('sha256').update(email.trim().toLowerCase()).digest('hex').slice(0, 16);
}

/**
 * Whether a click on Delete or Cancel may go on: only the person who asked, Delete only within
 * DELETE_BUTTON_SECONDS and for the email the preview shows. `{ ok, kind, reason }`.
 */
export function checkButton(customId, clickerId, previewEmail, nowSeconds = Math.floor(Date.now() / 1000)) {
  const [kind, userId, hash, at] = String(customId).split(':');
  if (kind === 'infra-cancel')
    return userId === clickerId
      ? { ok: true, kind: 'cancel' }
      : { ok: false, reason: 'Only the person who asked can cancel this.' };
  if (kind !== 'infra-delete') return { ok: false, reason: 'Unknown button.' };
  if (userId !== clickerId) return { ok: false, reason: 'Only the person who asked can delete this account.' };
  if (!previewEmail || emailHash(previewEmail) !== hash)
    return { ok: false, reason: "This preview doesn't match its account. Run the command again." };
  if (!(nowSeconds - Number(at) <= DELETE_BUTTON_SECONDS))
    return { ok: false, reason: 'This preview is more than 15 minutes old. Run the command again.' };
  return { ok: true, kind: 'delete' };
}

/** The account a preview is about, from its first line ("Account: <email> (…)"). */
export function previewEmail(content) {
  return /Account: \*\*([^*\s]+)\*\*/.exec(content ?? '')?.[1];
}

/** The script's one JSON line among the task's log lines (`--json`), or `{ ok: false }`. */
export function scriptResult(lines) {
  for (const line of [...lines].reverse()) {
    const text = String(line).trim();
    if (!text.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(text);
      if (typeof parsed.ok === 'boolean') return parsed;
    } catch {
      // Not the script's line.
    }
  }
  return { ok: false, error: 'the script printed no result' };
}

/**
 * The preview (`deleted` false) or the outcome: the account, then everything that goes side by side,
 * per organization, then what is kept and what stays. Kept under Discord's 2,000 characters.
 */
export function describePlan(plan, userId) {
  const done = plan.deleted;
  const lines = [
    done
      ? `<@${userId}> deleted the account. Account: **${plan.user.email}** (${plan.user.fullName})`
      : `Account: **${plan.user.email}** (${plan.user.fullName}). This is what deleting it removes:`,
  ];
  if (plan.deleteOrganizations.length === 0) lines.push('• No organization is deleted: it owns none alone.');
  for (const org of plan.deleteOrganizations) {
    const rows = Object.entries(org.rows).map(([table, count]) => `${table} ${count}`);
    lines.push(
      `• Organization **${org.name}** (\`${org.slug}\`, ${org.status})` +
        (org.otherMembers ? `: ${org.otherMembers} other team member(s) lose access` : ''),
      `  ${rows.length ? rows.join(', ') : 'no rows'}`,
    );
  }
  for (const org of plan.keepOrganizations)
    lines.push(
      `• Kept: **${org.name}** (\`${org.slug}\`): only its ${org.role.toLowerCase().replace('_', ' ')} membership goes`,
    );
  const p = plan.personal;
  lines.push(
    `• Also: ${p.invitationsToIt} invitation(s) to it, ${p.signInCodes} sign-in code(s), ${p.emailsToIt} email(s) to it` +
      (p.driveConnectionsElsewhere
        ? `, ${p.driveConnectionsElsewhere} Google Drive connection(s) in kept organizations`
        : '') +
      Object.entries(p.accountRows ?? {})
        .map(([table, count]) => `, ${table} ${count}`)
        .join(''),
    `• Files: ${plan.files.identity} identity file(s); ${plan.files.exports} export(s), which expire within a day`,
    "Stays: records on Sui and Walrus, copies in an Owner's Google Drive, emails already sent, logs.",
  );
  if (done && plan.storedFiles?.error)
    lines.push(`⚠️ The rows are gone, but deleting the files failed: ${plan.storedFiles.error}`);
  if (!done) lines.push('**Delete** cannot be undone. It works for 15 minutes, only for you.');
  let text = lines.join('\n');
  if (text.length > DISCORD_LIMIT) text = `${text.slice(0, DISCORD_LIMIT - 40)}\n… (cut: run the script for the rest)`;
  return text;
}
