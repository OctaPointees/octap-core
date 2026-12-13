import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Who is acting (OCT-333): the console user, the API key, or OctaP itself. A worker, the indexer
 * or a script has no request, so it acts as `SYSTEM`.
 */
export type AuditActor =
  | { type: 'USER'; id: string }
  | { type: 'CREDENTIAL'; id: string }
  | { type: 'SYSTEM'; id: null }
  // A customer acting on their own membership from the member portal; `id` is the membership.
  | { type: 'MEMBER'; id: string };

export const SYSTEM_ACTOR: AuditActor = { type: 'SYSTEM', id: null };

/**
 * The MCP tool call a request is part of (OCT-437): an AI app acting as the user. Each audited write
 * of the request is then recorded as done through that call, so the audit log, and the sealed record
 * built from it, says an AI app did it.
 */
export interface McpVia {
  callId: string;
  tool: string;
  client: string;
}

interface RequestContext {
  requestId: string;
  actor?: AuditActor;
  mcp?: McpVia;
}

const storage = new AsyncLocalStorage<RequestContext>();

/**
 * Runs the rest of an HTTP request inside its own context. `CorrelationIdMiddleware` calls it
 * first, before any guard; the guards then say who is acting (`setRequestActor`). Everything the
 * request does afterwards, across every `await`, sees the same context, so a write records its
 * actor without each service passing one down.
 */
export function runInRequestContext<T>(requestId: string, work: () => T): T {
  return storage.run({ requestId }, work);
}

/**
 * Runs `work` outside any request context: for background work started from inside a request (a
 * timer, a fire-and-forget write), so it never inherits that request's actor.
 */
export function outsideRequestContext<T>(work: () => T): T {
  return storage.exit(work);
}

/** Called by `ApiKeyGuard` and `ConsoleAccessGuard` once they have authenticated the caller. */
export function setRequestActor(actor: AuditActor): void {
  const context = storage.getStore();
  if (context) context.actor = actor;
}

/** Called by `ConsoleAccessGuard` for a request an MCP tool call makes. */
export function setRequestMcpCall(mcp: McpVia): void {
  const context = storage.getStore();
  if (context) context.mcp = mcp;
}

/** The MCP tool call of the current request, if it is one. */
export function currentMcpCall(): McpVia | undefined {
  return storage.getStore()?.mcp;
}

/** The authenticated caller of the current request, or `SYSTEM` outside one or before a guard. */
export function currentActor(): AuditActor {
  return storage.getStore()?.actor ?? SYSTEM_ACTOR;
}

/** Whether the current request has an authenticated caller: a public route or a worker has none. */
export function hasRequestActor(): boolean {
  return storage.getStore()?.actor !== undefined;
}

/** The current request's correlation id (OCT-60), or undefined outside a request. */
export function currentRequestId(): string | undefined {
  return storage.getStore()?.requestId;
}
