// The Discord slash command for staging (OCT-356): `/infra status`, `/infra start` and `/infra stop`, which call
// the power Lambda (power/index.mjs, OCT-355), and `/infra delete-account`, which runs
// scripts/delete-account.mjs as a one-off task of the api's task definition: a preview first, only
// its asker sees it, then Delete or Cancel. Every reply also says how much of the AWS credits is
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
import { DescribeTasksCommand, ECSClient, RunTaskCommand } from '@aws-sdk/client-ecs';
import { CloudWatchLogsClient, GetLogEventsCommand } from '@aws-sdk/client-cloudwatch-logs';
import {
  EMAIL,
  allowed,
  cancelButtonId,
  checkButton,
  deleteButtonId,
  describe,
  describePlan,
  previewEmail,
  scriptResult,
  signedByDiscord,
} from './interaction.mjs';

const env = (name, fallback) => {
  const value = process.env[name] ?? fallback;
  if (value === undefined || value === '') throw new Error(`${name} is not set`);
  return value;
};

const lambda = new LambdaClient({});
const ecs = new ECSClient({});
const logs = new CloudWatchLogsClient({});
const log = (event, fields = {}) => console.log(JSON.stringify({ event, ...fields }));

const EPHEMERAL = 64;
const ACTIONS = ['status', 'start', 'stop', 'delete-account'];
/**
 * Who may run each action: anyone in the server, or only the listed users and role. Anyone may
 * delete an account (Khánh, 2026-12-20): the preview and its Delete button, for the asker only, guard it.
 */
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
  const user = request.member?.user ?? request.user ?? {};
  const who = { userId: user.id, username: user.username };
  if (request.type === 3) return button(request, who, context);
  if (request.type !== 2 || request.data?.name !== 'infra') return reply(400, { error: 'unknown interaction' });

  const action = request.data.options?.[0]?.name;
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

  if (action === 'delete-account') {
    const email = request.data.options[0].options?.find((option) => option.name === 'email')?.value?.trim();
    if (!email || !EMAIL.test(email)) return message("Give the account's email: `/infra delete-account email:…`", true);
    log('discord_command', { ...who, action, step: 'preview' });
    await runLater(context, { action, step: 'preview', email, ...who, token: request.token });
    // Only the asker sees the preview: it names a person and their data.
    return reply(200, { type: 5, data: { flags: EPHEMERAL } });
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

/** Delete or Cancel under a delete-account preview. */
async function button(request, who, context) {
  if (request.guild_id !== env('DISCORD_GUILD_ID')) return message('This only runs in the OctaP server.', true);
  const email = previewEmail(request.message?.content);
  const check = checkButton(request.data?.custom_id, who.userId, email);
  if (!check.ok) {
    log('discord_refused', { ...who, action: 'delete-account', reason: check.reason });
    return message(check.reason, true);
  }
  if (check.kind === 'cancel') {
    log('discord_command', { ...who, action: 'delete-account', step: 'cancel' });
    return reply(200, { type: 7, data: { content: `Cancelled: nothing was deleted (${email}).`, components: [] } });
  }
  log('discord_command', { ...who, action: 'delete-account', step: 'delete' });
  await runLater(context, { action: 'delete-account', step: 'delete', email, ...who, token: request.token });
  // Replaces the buttons with "thinking" until the outcome edits the message.
  return reply(200, { type: 7, data: { content: `Deleting ${email}… (about 2 minutes)`, components: [] } });
}

/** The asynchronous second half, so Discord gets its answer within 3 seconds. */
function runLater(context, payload) {
  return lambda.send(
    new InvokeCommand({
      FunctionName: context.invokedFunctionArn,
      InvocationType: 'Event',
      Payload: JSON.stringify({ kind: 'run', ...payload }),
    }),
  );
}

// --- The work ---------------------------------------------------------------------------------------

async function run(event) {
  if (event.action === 'delete-account') return deleteAccount(event);
  const { action, userId, username, token } = event;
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

/**
 * `/infra delete-account`: the script with `--json` (a preview) or `--yes --json` (deleting), as a
 * one-off task of the api's task definition, which holds the database's address and the identity
 * files bucket. Staging must be running.
 */
async function deleteAccount({ step, email, userId, username, token }) {
  const started = Date.now();
  try {
    const status = await invokePower('status');
    if (status.state !== 'running' || status.database !== 'available') {
      await edit(token, `Staging is ${status.state}: run \`/infra start\` first, then try again.`);
      return;
    }
    const args = ['--email', email, '--json', ...(step === 'delete' ? ['--yes'] : [])];
    const result = await runScript(args, userId);
    if (!result.ok) {
      log('discord_failed', {
        userId,
        username,
        action: 'delete-account',
        step,
        error: result.error,
        ms: Date.now() - started,
      });
      await edit(
        token,
        `\`/infra delete-account\` ${step === 'delete' ? 'deleted nothing' : 'stopped'}: ${result.error}`,
      );
      return;
    }
    const content = describePlan(result, userId);
    const components =
      step === 'preview'
        ? [
            {
              type: 1,
              components: [
                { type: 2, style: 4, label: 'Delete', custom_id: deleteButtonId(userId, email) },
                { type: 2, style: 2, label: 'Cancel', custom_id: cancelButtonId(userId) },
              ],
            },
          ]
        : [];
    log('discord_done', {
      userId,
      username,
      action: 'delete-account',
      step,
      // Who deleted which account, kept in the Lambda's logs.
      account: result.user.email,
      organizations: result.deleteOrganizations.map((org) => org.slug),
      ms: Date.now() - started,
    });
    await edit(token, content, components);
  } catch (error) {
    log('discord_failed', { userId, username, action: 'delete-account', step, error: error.message });
    await edit(token, `\`/infra delete-account\` failed: ${error.message}. Nothing more was deleted after the error.`);
  }
}

async function invokePower(action) {
  const result = await lambda.send(
    new InvokeCommand({ FunctionName: env('POWER_FUNCTION'), Payload: JSON.stringify({ action }) }),
  );
  const payload = JSON.parse(Buffer.from(result.Payload ?? []).toString('utf8') || 'null');
  if (result.FunctionError) throw new Error(payload?.errorMessage ?? result.FunctionError);
  return payload;
}

const TASK_TIMEOUT_MS = 10 * 60 * 1000;

/** Runs the script in a one-off api task, waits for it to stop and reads its JSON line from the logs. */
async function runScript(args, userId) {
  const run = await ecs.send(
    new RunTaskCommand({
      cluster: env('ECS_CLUSTER'),
      taskDefinition: env('API_TASK_FAMILY'),
      launchType: 'FARGATE',
      count: 1,
      startedBy: `discord-${userId}`.slice(0, 36),
      networkConfiguration: {
        awsvpcConfiguration: {
          subnets: env('TASK_SUBNETS').split(','),
          securityGroups: [env('TASK_SECURITY_GROUP')],
          assignPublicIp: 'ENABLED',
        },
      },
      overrides: {
        containerOverrides: [{ name: 'api', command: ['node', 'scripts/delete-account.mjs', ...args] }],
      },
    }),
  );
  const task = run.tasks?.[0];
  if (!task) throw new Error(`the task didn't start (${run.failures?.[0]?.reason ?? 'no reason given'})`);
  const taskId = task.taskArn.split('/').pop();

  const deadline = Date.now() + TASK_TIMEOUT_MS;
  let stopped;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5000));
    const described = await ecs.send(new DescribeTasksCommand({ cluster: env('ECS_CLUSTER'), tasks: [task.taskArn] }));
    if (described.tasks?.[0]?.lastStatus === 'STOPPED') {
      stopped = described.tasks[0];
      break;
    }
  }
  if (!stopped) throw new Error(`task ${taskId} is still running after 10 minutes; check its logs`);

  // The logs can trail the task's stop by a few seconds.
  let result = { ok: false, error: 'the script printed no result' };
  for (let attempt = 0; attempt < 4 && result.error === 'the script printed no result'; attempt += 1) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 3000));
    const events = await logs
      .send(
        new GetLogEventsCommand({
          logGroupName: env('TASK_LOG_GROUP'),
          logStreamName: `api/api/${taskId}`,
          startFromHead: true,
        }),
      )
      .catch((error) => (error.name === 'ResourceNotFoundException' ? { events: [] } : Promise.reject(error)));
    result = scriptResult((events.events ?? []).map((e) => e.message));
  }
  if (!result.ok && stopped.containers?.[0]?.exitCode !== 0 && result.error === 'the script printed no result')
    return {
      ok: false,
      error: `the task stopped (${stopped.stoppedReason ?? `exit ${stopped.containers?.[0]?.exitCode}`})`,
    };
  return result;
}

/** Replaces the deferred reply. The interaction token allows it for 15 minutes. */
async function edit(token, content, components) {
  const url = `https://discord.com/api/v10/webhooks/${env('DISCORD_APPLICATION_ID')}/${token}/messages/@original`;
  const response = await fetch(url, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content, allowed_mentions: { parse: [] }, ...(components ? { components } : {}) }),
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
