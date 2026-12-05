// The Discord slash command for staging (OCT-356): `/infra status`, `/infra start` and `/infra stop`, which call
// the power Lambda (power/index.mjs, OCT-355). Every reply also says how much of the AWS credits is
// left (OCT-421). Discord posts each command to this Lambda's function URL; it answers within
// Discord's 3 seconds with a deferred reply, then invokes itself asynchronously to do the work and
// edit that reply with the outcome.
//
// It holds no secret. Every request must carry Discord's Ed25519 signature, checked with the
// application's public key (public by design). The reply is edited through the interaction's own
// token, valid 15 minutes, so the bot token is needed only to register the command (register.mjs).
//
// The AWS SDK v3 ships with the Node.js Lambda runtime; nothing is bundled.
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { allowed, describe, signedByDiscord } from './interaction.mjs';

const env = (name, fallback) => {
  const value = process.env[name] ?? fallback;
  if (value === undefined || value === '') throw new Error(`${name} is not set`);
  return value;
};

const lambda = new LambdaClient({});
const log = (event, fields = {}) => console.log(JSON.stringify({ event, ...fields }));

const EPHEMERAL = 64;
const ACTIONS = ['status', 'start', 'stop'];
/** Who may run each action: anyone in the server, or only the listed users and role. */
const RESTRICTED = new Set(['start', 'stop']);

export async function handler(event, context) {
  // The asynchronous second half: do the work, then edit the deferred reply.
  if (event?.kind === 'run') return run(event);
  return interaction(event, context);
}

// --- Discord's request ----------------------------------------------------------------------------

async function interaction(event, context) {
  const body = event.isBase64Encoded ? Buffer.from(event.body ?? '', 'base64').toString('utf8') : (event.body ?? '');
  const headers = lowerCase(event.headers);
  const signature = headers['x-signature-ed25519'];
  if (!signedByDiscord(body, signature, headers['x-signature-timestamp'], env('DISCORD_PUBLIC_KEY'))) {
    log('discord_unsigned');
    return reply(401, { error: 'invalid request signature' });
  }

  const request = JSON.parse(body);
  // PING: Discord checks the endpoint when it is saved in the developer portal.
  if (request.type === 1) return reply(200, { type: 1 });
  if (request.type !== 2 || request.data?.name !== 'infra') return reply(400, { error: 'unknown interaction' });

  const user = request.member?.user ?? request.user ?? {};
  const action = request.data.options?.[0]?.name;
  const who = { userId: user.id, username: user.username };
  if (request.guild_id !== env('DISCORD_GUILD_ID')) {
    log('discord_refused', { ...who, action, reason: 'other server' });
    return message('This command only runs in the OctaP server.', true);
  }
  if (!ACTIONS.includes(action)) return message(`Unknown action. Use ${ACTIONS.join(', ')}.`, true);
  const list = { userIds: process.env.DISCORD_ALLOWED_USER_IDS, roleId: process.env.DISCORD_ALLOWED_ROLE_ID };
  if (RESTRICTED.has(action) && !allowed(user.id, request.member?.roles ?? [], list)) {
    log('discord_refused', { ...who, action, reason: 'not allowed' });
    return message(`You can't ${action} staging. Ask someone on the infra list.`, true);
  }

  log('discord_command', { ...who, action });
  await lambda.send(
    new InvokeCommand({
      FunctionName: context.invokedFunctionArn,
      InvocationType: 'Event',
      Payload: JSON.stringify({ kind: 'run', action, ...who, token: request.token }),
    }),
  );
  // "OctaP is thinking…", public, so the channel sees who ran what until the outcome replaces it.
  return reply(200, { type: 5 });
}

// --- The work ---------------------------------------------------------------------------------------

async function run({ action, userId, username, token }) {
  const started = Date.now();
  // Read alongside the power Lambda, so it adds no wait; it never fails the reply.
  const credits = accountCredits();
  let content;
  try {
    const result = await lambda.send(
      new InvokeCommand({
        FunctionName: env('POWER_FUNCTION'),
        Payload: JSON.stringify({ action }),
      }),
    );
    const payload = JSON.parse(Buffer.from(result.Payload ?? []).toString('utf8') || 'null');
    if (result.FunctionError) throw new Error(payload?.errorMessage ?? result.FunctionError);
    content = describe(action, userId, payload, await credits);
    log('discord_done', { userId, username, action, state: payload?.state, ms: Date.now() - started });
  } catch (error) {
    content = `<@${userId}> \`/infra ${action}\` failed: ${error.message}. Run \`/infra status\` to see where it stopped.`;
    log('discord_failed', { userId, username, action, error: error.message, ms: Date.now() - started });
  }
  await edit(token, content);
}

// A slow us-east-1 must not hold back the reply, `/infra stop`'s included.
const CREDITS_TIMEOUT_MS = 3000;

/**
 * The account's AWS credits, from the Free Tier API (`GetAccountPlanState`, served from us-east-1
 * whatever the stack's region). `{ error }` when it can't be read within CREDITS_TIMEOUT_MS, such as
 * when the runtime's SDK predates the API.
 */
async function accountCredits() {
  let timer;
  const timedOut = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ error: 'timed out' }), CREDITS_TIMEOUT_MS);
  });
  try {
    return await Promise.race([readCredits(), timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

async function readCredits() {
  try {
    const { FreeTierClient, GetAccountPlanStateCommand } = await import('@aws-sdk/client-freetier');
    const client = new FreeTierClient({
      region: 'us-east-1',
      maxAttempts: 1,
      requestHandler: { requestTimeout: CREDITS_TIMEOUT_MS },
    });
    return await client.send(new GetAccountPlanStateCommand({}));
  } catch (error) {
    log('discord_credits_failed', { error: error.message });
    return { error: error.name === 'AccessDeniedException' ? 'no permission' : 'not available' };
  }
}

/** Replaces the deferred reply. The interaction token allows it for 15 minutes. */
async function edit(token, content) {
  const url = `https://discord.com/api/v10/webhooks/${env('DISCORD_APPLICATION_ID')}/${token}/messages/@original`;
  const response = await fetch(url, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
  });
  if (!response.ok) log('discord_edit_failed', { status: response.status });
}

// --- Helpers ------------------------------------------------------------------------------------------

function lowerCase(headers = {}) {
  return Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));
}

function reply(statusCode, body) {
  return { statusCode, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
}

function message(content, ephemeral) {
  return reply(200, { type: 4, data: { content, flags: ephemeral ? EPHEMERAL : 0 } });
}
