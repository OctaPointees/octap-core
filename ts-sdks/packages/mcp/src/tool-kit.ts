import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import { OctaApiError } from '@octap/sdk';
import * as z from 'zod/v4';

export const REQUEST_TIMEOUT_MS = 12_000;

/** The tool call a Core request serves: the tool's name, and an id drawn once per call. */
export interface ToolCall {
  tool: string;
  id: string;
}

const toolCalls = new AsyncLocalStorage<ToolCall>();

/**
 * The tool call running now, if any. The console client sends it with every request, so Core can
 * record each call once, whoever made it and however many requests it needs (OCT-296).
 */
export function currentToolCall(): ToolCall | undefined {
  return toolCalls.getStore();
}

/** Runs one tool call, with its own id, so every Core request it makes names it. */
export function runToolCall<T>(tool: string, work: () => Promise<T>): Promise<T> {
  return toolCalls.run({ tool, id: randomUUID() }, work);
}

/**
 * Makes every tool registered on `server` a named tool call (`runToolCall`), however it is
 * registered: `registerRead` or `server.registerTool` directly. Core refuses a request with an MCP
 * token that names no call (400), so a tool registered around this would fail. `createServer` applies
 * it before registering anything.
 */
export function namingToolCalls(server: McpServer): McpServer {
  const register = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
  server.registerTool = ((name: string, config: unknown, handler: (...args: unknown[]) => unknown) =>
    register(name, config, (...args: unknown[]) =>
      runToolCall(name, async () => handler(...args)),
    )) as unknown as McpServer['registerTool'];
  return server;
}

export type ToolExtra = ServerContext & { signal?: AbortSignal };

/** Read-only tools: they never change anything, and they reach Core (outside this process). */
export const READ_ONLY = { readOnlyHint: true, openWorldHint: true } as const;

export function isOctaApiError(err: unknown): err is OctaApiError {
  if (err instanceof OctaApiError) return true;
  if (err !== null && typeof err === 'object') {
    const candidate = err as Record<string, unknown>;
    return typeof candidate.statusCode === 'number' && candidate.name === 'OctaApiError';
  }
  return false;
}

/** Thrown when a tool that reads "the signed-in member" has no member bound to the request. */
export class MemberBindingError extends Error {
  constructor() {
    super('No authenticated member is bound to this request.');
    this.name = 'MemberBindingError';
  }
}

function errorResult(text: string) {
  return { isError: true as const, content: [{ type: 'text' as const, text }] };
}

/** What the model should do after each refusal, so it neither retries blindly nor gives up silently. */
export const READ_ERRORS = {
  expired: 'The sign-in expired or was revoked. Ask the user to sign in again from their MCP client; do not retry.',
  denied:
    'Core denied this read: the signed-in role may not read this (some reads are Owner only), or the user lost ' +
    'access. Do not retry; tell the user.',
  notFound:
    'No matching member or resource was found in the connected organization. Look it up first (find_member, ' +
    'list_vouchers, list_campaigns) and use the id it returns.',
  conflict: 'This changed while it was being read. Read it again once before answering.',
  invalid:
    'Core rejected this request. Check the tool inputs: ids from the lookup tools, dates as ISO 8601 with an ' +
    'offset. Correct them before calling again.',
  rateLimited: 'Rate limited; do not retry this call in this turn.',
  unavailable: 'Core is temporarily unavailable; do not retry this call in this turn.',
} as const;

/**
 * A bounded, model-safe error: the status decides the message, never Core's body or the request.
 * `notFound` names what a 404 means for this tool ("No voucher with this id…").
 */
export function safeError(tool: string, error: unknown, notFound?: string) {
  if (error instanceof MemberBindingError) {
    console.error(JSON.stringify({ event: 'mcp_member_binding_failed' }));
    return errorResult(error.message);
  }
  if (isOctaApiError(error)) {
    console.error(JSON.stringify({ event: 'core_api_error', tool, status: error.statusCode }));
    const message =
      error.statusCode === 401
        ? READ_ERRORS.expired
        : error.statusCode === 403
          ? READ_ERRORS.denied
          : error.statusCode === 404
            ? (notFound ?? READ_ERRORS.notFound)
            : error.statusCode === 409
              ? READ_ERRORS.conflict
              : error.statusCode === 429
                ? READ_ERRORS.rateLimited
                : error.statusCode >= 500
                  ? READ_ERRORS.unavailable
                  : READ_ERRORS.invalid;
    return errorResult(message);
  }

  // Do not serialize arbitrary errors: SDK/network errors may contain sensitive request details.
  console.error(JSON.stringify({ event: 'core_request_failed', tool }));
  return errorResult('Core could not complete this read. Check the local server logs.');
}

/**
 * A tool's answer: JSON text for every host, and the same value as structured content when the tool
 * declares an output schema (`structured`).
 */
export function result(tool: string, value: unknown, structured = false) {
  console.error(JSON.stringify({ event: 'mcp_tool_result', tool, outcome: 'success' }));
  const content = [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }];
  return structured ? { content, structuredContent: value as Record<string, unknown> } : { content };
}

export function combineSignal(extra?: Pick<ToolExtra, 'signal' | 'mcpReq'>): AbortSignal {
  const hostSignal = extra?.signal ?? extra?.mcpReq?.signal;
  const timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  return hostSignal ? AbortSignal.any([hostSignal, timeoutSignal]) : timeoutSignal;
}

/** Rewrites a tool's value before it is returned (`CreateServerOptions.project`). */
export type Projection<Name extends string> = (tool: Name, value: unknown) => unknown;

/** What a contact field reads as once hidden. */
export const HIDDEN_CONTACT = '[hidden]';
const CONTACT_FIELDS = new Set(['email', 'phoneNumber']);
/** Something shaped like an email address, wherever it sits in a string. */
const EMAIL = /[^\s@"'<>()[\],;:]+@[^\s@"'<>()[\],;:]+\.[^\s@"'<>()[\],;:]+/g;

/**
 * A projection that replaces every `email` and `phoneNumber` in a tool's value with `[hidden]`, at
 * any depth: members, staff and invitations alike, and any email address inside another string, such
 * as an audit entry's actor label, which falls back to a user's email when they have no name. The
 * value keeps its shape, and a missing contact stays `null`. For hosts that send tool results to a
 * third-party model and never need the contact itself to answer, such as the dashboard assistant.
 */
export function hideContacts<Name extends string>(tool: Name, value: unknown): unknown {
  void tool;
  const walk = (item: unknown): unknown => {
    if (typeof item === 'string') return item.replace(EMAIL, HIDDEN_CONTACT);
    if (Array.isArray(item)) return item.map(walk);
    if (!item || typeof item !== 'object') return item;
    return Object.fromEntries(
      Object.entries(item).map(([key, field]) => [
        key,
        CONTACT_FIELDS.has(key) && typeof field === 'string' ? HIDDEN_CONTACT : walk(field),
      ]),
    );
  };
  return walk(value);
}

export interface ReadTool<Args, Value extends Record<string, unknown>> {
  description: string;
  input: z.ZodType<Args>;
  /** Declared to the host and checked by the SDK, unless a projection rewrites the value. */
  output: z.ZodObject;
  /** What a 404 means for this tool. */
  notFound?: string;
  run: (args: Args, signal: AbortSignal, extra: ToolExtra) => Promise<Value>;
}

/**
 * Registers a read-only tool. Every value is built from whitelisted fields by the tool itself, so
 * nothing Core adds later reaches the model unreviewed. With a projection (`project`), the value it
 * returns may have any shape, so no output schema is declared then.
 */
export function registerRead<Name extends string, Args, Value extends Record<string, unknown>>(
  server: McpServer,
  name: Name,
  tool: ReadTool<Args, Value>,
  project?: Projection<Name>,
) {
  server.registerTool(
    name,
    {
      description: tool.description,
      inputSchema: tool.input,
      ...(project ? {} : { outputSchema: tool.output }),
      annotations: READ_ONLY,
    },
    async (args: Args, extra: ToolExtra) => {
      try {
        const value = await tool.run(args, combineSignal(extra), extra);
        return project ? result(name, project(name, value)) : result(name, value, true);
      } catch (error) {
        return safeError(name, error, tool.notFound);
      }
    },
  );
}

/** `value ?? null`, so a field Core leaves out is `null` in the answer rather than missing. */
export const orNull = <T>(value: T | undefined | null): T | null => value ?? null;

export const nullableString = z.string().nullable();
export const nullableNumber = z.number().nullable();
/** Points and money: a number, or a decimal string where Core or an older client sends one. */
export const nullableAmount = z.union([z.number(), z.string()]).nullable();

/** An instant as ISO 8601 to the second at an offset such as `+07:00` (`Z` for UTC). */
export function isoAtOffset(at: number, offset: string): string {
  const match = /^([+-])(\d{2}):(\d{2})$/.exec(offset);
  if (!match || offset === '+00:00') return `${new Date(at).toISOString().slice(0, 19)}Z`;
  const minutes = (match[1] === '-' ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3]));
  return `${new Date(at + minutes * 60_000).toISOString().slice(0, 19)}${offset}`;
}

/** An instant as ISO 8601 in an IANA time zone; in UTC when the zone is missing or unknown. */
export function isoInZone(at: number, timeZone: string | null): string {
  try {
    const name = new Intl.DateTimeFormat('en-US', { timeZone: timeZone ?? 'UTC', timeZoneName: 'longOffset' })
      .formatToParts(at)
      .find((part) => part.type === 'timeZoneName')?.value;
    return isoAtOffset(at, name?.replace('GMT', '') || 'Z');
  } catch {
    return isoAtOffset(at, 'Z');
  }
}
