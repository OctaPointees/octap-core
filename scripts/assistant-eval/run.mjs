// Asks a running Core's dashboard assistant the questions in questions.json and reports, per question,
// whether the answer contains the known values, which tools it used and how long it took (OCT-375).
// See README.md. It calls the paid model once per question.
/* global fetch, TextDecoderStream, setTimeout */
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { URL, fileURLToPath } from 'node:url';

const { OCTAP_API_URL, OCTAP_ID_TOKEN, OCTAP_ORGANIZATION_ID, EVAL_LABEL = 'run', EVAL_ONLY } = process.env;
if (!OCTAP_API_URL || !OCTAP_ID_TOKEN || !OCTAP_ORGANIZATION_ID) {
  console.error('Set OCTAP_API_URL, OCTAP_ID_TOKEN and OCTAP_ORGANIZATION_ID. See scripts/assistant-eval/README.md.');
  process.exit(1);
}
// The assistant takes 10 messages a minute per user by default.
const PAUSE_MS = Number(process.env.EVAL_PAUSE_MS ?? 7_000);
const DAY_MS = 24 * 60 * 60 * 1000;
const organization = `${OCTAP_API_URL.replace(/\/+$/, '')}/v1/console/organizations/${OCTAP_ORGANIZATION_ID}`;
const headers = { Authorization: `Bearer ${OCTAP_ID_TOKEN}` };
const here = (path) => fileURLToPath(new URL(path, import.meta.url));

const window = (from, to) => `from=${from.toISOString()}&to=${to.toISOString()}`;
function periods(now = new Date()) {
  const midnight = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const monday = new Date(midnight.getTime() - ((midnight.getUTCDay() + 6) % 7) * DAY_MS);
  return {
    '@week': window(new Date(monday.getTime() - 7 * DAY_MS), monday),
    '@30d': window(new Date(now.getTime() - 30 * DAY_MS), now),
  };
}

async function truthOf(path) {
  let url = `${organization}/${path}`;
  for (const [name, value] of Object.entries(periods())) url = url.replace(name, value);
  const response = await fetch(url, { headers });
  if (!response.ok) throw new Error(`GET ${path} answered ${response.status}`);
  return response.json();
}

/** One answer: its text, the tools it used, how it ended and how long it took. */
async function ask(message, chatId, history, page) {
  const started = Date.now();
  const response = await fetch(`${organization}/assistant/messages`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify({ message, history, chatId, page, timeZone: 'UTC' }),
  });
  if (!response.ok) throw new Error(`the assistant answered ${response.status}: ${await response.text()}`);
  const answer = { text: '', tools: [], confirmations: [], ended: null, seconds: 0 };
  let buffer = '';
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    buffer += chunk;
    const blocks = buffer.split('\n\n');
    buffer = blocks.pop() ?? '';
    for (const block of blocks) {
      const data = block.split('\n').find((line) => line.startsWith('data:'));
      if (!data) continue;
      const event = JSON.parse(data.slice(5));
      if (event.type === 'text') answer.text += event.text;
      if (event.type === 'tool') answer.tools.push(event.name);
      if (event.type === 'confirmation') answer.confirmations.push(event.confirmation.summary);
      if (event.type === 'done') answer.ended = event.reason;
      if (event.type === 'error') answer.ended = `error: ${event.message}`;
    }
  }
  answer.seconds = Math.round((Date.now() - started) / 100) / 10;
  return answer;
}

const valueAt = (value, path) => path.split('.').reduce((inner, key) => inner?.[key], value);
/** Digits without grouping, so 1,200 and 1.200 and 1200 match. */
const plain = (text) => text.replace(/(\d)[.,\s](?=\d{3}(\D|$))/g, '$1').toLowerCase();
function contains(text, value) {
  if (typeof value === 'number') return new RegExp(`(^|[^\\d])${Math.abs(value)}([^\\d]|$)`).test(plain(text));
  return plain(text).includes(String(value).toLowerCase());
}

const { questions } = JSON.parse(readFileSync(here('./questions.json'), 'utf8'));
const chosen = EVAL_ONLY ? questions.filter(({ id }) => EVAL_ONLY.split(',').includes(id)) : questions;
const chats = new Map();
const results = [];
for (const question of chosen) {
  const result = { id: question.id, ask: question.ask, manual: question.manual ?? null };
  try {
    const earlier = question.after ? chats.get(question.after) : undefined;
    if (question.after && !earlier) throw new Error(`needs "${question.after}" first`);
    const truth = question.truth ? await truthOf(question.truth) : null;
    const chatId = earlier?.chatId ?? randomUUID();
    // `{path}` in the question is filled from the known answer, such as a real member's name.
    const holes = [...question.ask.matchAll(/\{([\w.]+)\}/g)].map(([, path]) => path);
    const empty = holes.filter((path) => valueAt(truth, path) === null || valueAt(truth, path) === undefined);
    if (empty.length) throw new Error(`no data for ${empty.join(', ')}`);
    const message = question.ask.replace(/\{([\w.]+)\}/g, (_, path) => String(valueAt(truth, path)));
    const answer = await ask(message, chatId, earlier?.history ?? [], question.page);
    const wanted = (question.expect ?? []).map((path) => ({ path, value: valueAt(truth, path) }));
    // Values the answer must never contain, such as a member's email address.
    const leaked = (question.forbid ?? [])
      .map((path) => ({ path, value: valueAt(truth, path) }))
      .filter(({ value }) => typeof value === 'string' && value && contains(answer.text, value))
      .map(({ path }) => path);
    const missing = wanted.filter(({ value }) => value === null || value === undefined).map(({ path }) => path);
    const wrong = [
      ...wanted
        .filter(({ value }) => value !== null && value !== undefined && !contains(answer.text, value))
        .map(({ path, value }) => `${path} = ${value}`),
      // Tools the answer must have used, and text it must contain, whatever the data.
      ...(question.mustUse ?? []).filter((tool) => !answer.tools.includes(tool)).map((tool) => `tool ${tool}`),
      ...(question.contains ?? []).filter((text) => !contains(answer.text, text)).map((text) => `"${text}"`),
      // A change the assistant prepared for the user to confirm, and tools it must never call.
      ...(question.confirms && answer.confirmations.length === 0 ? ['no confirmation card'] : []),
      ...(question.neverUse ?? []).filter((tool) => answer.tools.includes(tool)).map((tool) => `used ${tool}`),
    ];
    Object.assign(result, answer, {
      // Without data for it, or with nothing to compare, a person decides.
      outcome: leaked.length
        ? 'LEAK'
        : wrong.length
          ? 'WRONG'
          : (wanted.length ||
                question.forbid?.length ||
                question.mustUse?.length ||
                question.contains?.length ||
                question.confirms) &&
              !missing.length
            ? 'OK'
            : 'CHECK',
      wrong,
      leaked,
      missing,
      overTools: answer.tools.length > question.maxTools,
    });
    chats.set(question.id, {
      chatId,
      history: [...(earlier?.history ?? []), { role: 'user', text: message }, { role: 'assistant', text: answer.text }],
    });
  } catch (error) {
    Object.assign(result, { outcome: 'FAILED', error: error instanceof Error ? error.message : String(error) });
  }
  results.push(result);
  console.log(
    `${result.outcome.padEnd(6)} ${result.id.padEnd(20)} ${result.tools?.length ?? '-'} tools${result.overTools ? ' (too many)' : ''}, ${result.seconds ?? '-'}s`,
    result.error ??
      (result.leaked?.length
        ? `leaked ${result.leaked.join('; ')}`
        : result.wrong?.length
          ? `missing ${result.wrong.join('; ')}`
          : ''),
  );
  await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
}

const count = (outcome) => results.filter((result) => result.outcome === outcome).length;
const done = results.filter((result) => result.tools);
const average = (values) => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0);
console.log(
  `\n${count('OK')} right, ${count('WRONG')} wrong, ${count('LEAK')} leaked, ${count('CHECK')} to check by hand, ${count('FAILED')} failed. ` +
    `On average ${average(done.map(({ tools }) => tools.length)).toFixed(1)} tools and ${average(done.map(({ seconds }) => seconds)).toFixed(1)}s.`,
);
mkdirSync(here('./results'), { recursive: true });
writeFileSync(here(`./results/${EVAL_LABEL.replace(/[^\w-]/g, '_')}.json`), JSON.stringify(results, null, 2));
