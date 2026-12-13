import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import type { Redis } from 'ioredis';
import type { McpConfirmation, McpTokenIntrospection } from '@octap/contracts';
import { REDIS_CLIENT } from '#infra/cache/redis.provider.js';
import { emailCodeChangeOf, emailCodeOnlyInConsole } from '#domain/identity/email-code-changes.js';

/** The header an MCP host's write carries: the confirmation it applies. */
export const MCP_CONFIRMATION_HEADER = 'x-mcp-confirmation';
/**
 * The header a console write carries when the user pressed Confirm on a change the dashboard assistant
 * prepared (OCT-422): the same confirmation, applied with the user's own Google sign-in.
 */
export const ASSISTANT_CONFIRMATION_HEADER = 'x-assistant-confirmation';
/** How long a prepared change waits for the user to confirm it. */
export const CONFIRMATION_TTL_SECONDS = 300;
/** How long a retry with the same confirmation gets the first answer back. */
export const RESULT_TTL_SECONDS = 600;
const WRITE_METHODS = ['POST', 'PATCH', 'PUT', 'DELETE'] as const;
const MAX_BODY_LENGTH = 16_384;
const MAX_SUMMARY_LENGTH = 1_000;

/** The request a write is checked against: what the guard sees. */
export interface McpWriteRequest {
  method: string;
  path: string;
  body: unknown;
}

/** What the guard decided: apply the change once, or answer a retry with the first result. */
/** A pending change the guard took to make, kept so it can go back if making it is refused. */
export interface TakenConfirmation {
  raw: string;
  /** Milliseconds it had left. */
  ttlMs: number;
}

export type McpConfirmationOutcome =
  { kind: 'apply'; id: string; taken: TakenConfirmation } | { kind: 'replay'; body: unknown };

/**
 * Deletes the pending change only if it is still the one the caller checked, and returns the time it
 * had left; -2 when another request took it first. One step, so two clicks at once make it once.
 */
const TAKE_SCRIPT =
  "if redis.call('GET', KEYS[1]) ~= ARGV[1] then return -2 end " +
  "local ttl = redis.call('PTTL', KEYS[1]) redis.call('DEL', KEYS[1]) return ttl";

/** Who a confirmation belongs to: one user, in one organization, through one MCP client. */
export interface ConfirmationBinding {
  userId: string;
  organizationId: string;
  clientId: string;
}
type Binding = ConfirmationBinding;

interface PendingRecord extends Binding {
  method: string;
  path: string;
  /** The body as JSON text, exactly as prepared. */
  body: string;
  summary: string;
  expiresAt: number;
}

interface ResultRecord extends Binding {
  method: string;
  path: string;
  body: string;
  result: unknown;
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const bodyText = (body: unknown) => JSON.stringify(body ?? {});

/**
 * Confirmed writes for MCP hosts (OCT-314). A host prepares a change (`prepare`): Core stores the exact
 * request, bound to the user, organization and MCP client, and returns an id plus the summary to show
 * the user. Only once the user agrees does the host send that request with the id
 * (`X-Mcp-Confirmation`). The console guard consumes the id (`consume`): it works once, for that
 * request only, within 5 minutes.
 *
 * The id is also the idempotency key. After the change, its answer is kept for 10 minutes
 * (`storeResult`), so a retry of the same request returns the same answer instead of making the change
 * again. Everything lives in Redis under hashed keys with its TTL.
 */
@Injectable()
export class McpConfirmationService {
  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  /** Stores a change to confirm. The route checks nothing else: the write itself is checked when applied. */
  async prepare(token: McpTokenIntrospection, organizationId: string, input: unknown): Promise<McpConfirmation> {
    const body = (input ?? {}) as Record<string, unknown>;
    const method = typeof body.method === 'string' ? body.method.toUpperCase() : '';
    if (!(WRITE_METHODS as readonly string[]).includes(method))
      throw new BadRequestException(`method must be one of ${WRITE_METHODS.join(', ')}`);
    const prefix = `/v1/console/organizations/${organizationId}/`;
    const path = body.path;
    if (
      typeof path !== 'string' ||
      path.length > 500 ||
      !path.startsWith(prefix) ||
      !/^[A-Za-z0-9/_-]+$/.test(path.slice(prefix.length))
    )
      throw new BadRequestException(`path must be a console route of this organization (${prefix}...)`);
    const requestBody = body.body ?? {};
    if (typeof requestBody !== 'object' || requestBody === null || Array.isArray(requestBody))
      throw new BadRequestException('body must be a JSON object');
    const text = bodyText(requestBody);
    if (text.length > MAX_BODY_LENGTH) throw new BadRequestException('body is too large');
    // Refused now rather than when applied, so the user is never asked to confirm a change that
    // can't be made this way.
    const change = emailCodeChangeOf(method, path, organizationId, requestBody);
    if (change !== undefined) throw new ForbiddenException(emailCodeOnlyInConsole(change));
    const summary = typeof body.summary === 'string' ? body.summary.trim() : '';
    if (!summary || summary.length > MAX_SUMMARY_LENGTH)
      throw new BadRequestException(`summary must be 1-${MAX_SUMMARY_LENGTH} characters`);

    const id = randomBytes(24).toString('base64url');
    const record: PendingRecord = {
      ...binding(token),
      method,
      path,
      body: text,
      summary,
      expiresAt: Math.floor(Date.now() / 1000) + CONFIRMATION_TTL_SECONDS,
    };
    await this.redis.set(this.key('pending', id), JSON.stringify(record), 'EX', CONFIRMATION_TTL_SECONDS);
    // Which changes this binding has open, by their hashed key, so `hasPending` can tell (OCT-422).
    const open = this.openKey(record);
    await this.redis.zadd(open, record.expiresAt * 1000, hash(id));
    await this.redis.expire(open, CONFIRMATION_TTL_SECONDS);
    return view(id, record);
  }

  /** A pending change of this connection, for the host to show before applying it. */
  async get(token: ConfirmationBinding, id: string): Promise<McpConfirmation> {
    const raw = await this.redis.get(this.key('pending', id));
    const record = raw ? (JSON.parse(raw) as PendingRecord) : null;
    if (!record || !sameBinding(record, token))
      throw new NotFoundException('No pending change with this id. It expired or was already made; prepare it again.');
    return view(id, record);
  }

  /**
   * Called by the console guard before an MCP write runs. Consumes the confirmation (once, even when
   * two requests race), or recognizes a retry of a change already made.
   */
  async consume(token: ConfirmationBinding, request: McpWriteRequest, id: string): Promise<McpConfirmationOutcome> {
    const key = this.key('pending', id);
    const raw = await this.redis.get(key);
    if (!raw) return this.replay(token, request, id);
    // Checked first and used up last: a request refused here leaves the change pending for its owner.
    const record = JSON.parse(raw) as PendingRecord;
    if (!sameBinding(record, token)) throw new ForbiddenException('This confirmation belongs to another connection.');
    if (!sameRequest(record, request))
      throw new ForbiddenException('This request is not the change that was confirmed. Prepare it again.');
    const ttlMs = Number(await this.redis.eval(TAKE_SCRIPT, 1, key, raw));
    if (ttlMs === -2) return this.replay(token, request, id);
    return { kind: 'apply', id, taken: { raw, ttlMs } };
  }

  /**
   * Puts back a change whose write was refused (a 4xx: nothing was made), with the time it had left, so
   * the user can press Confirm again once the reason is fixed, or cancel it. Never over a newer one.
   */
  async restore(id: string, taken: TakenConfirmation) {
    if (taken.ttlMs > 0) await this.redis.set(this.key('pending', id), taken.raw, 'PX', taken.ttlMs, 'NX');
  }

  /** A confirmation no longer pending: the first answer for a retry of the same request, or a 409. */
  private async replay(
    token: ConfirmationBinding,
    request: McpWriteRequest,
    id: string,
  ): Promise<McpConfirmationOutcome> {
    const done = await this.redis.get(this.key('result', id));
    const result = done ? (JSON.parse(done) as ResultRecord) : null;
    if (result && sameBinding(result, token) && sameRequest(result, request))
      return { kind: 'replay', body: result.result };
    throw new ConflictException('This change was already made, or its confirmation expired. Prepare it again.');
  }

  /** Keeps a made change's answer, so a retry with the same confirmation gets it back. */
  async storeResult(token: ConfirmationBinding, request: McpWriteRequest, id: string, result: unknown) {
    const record: ResultRecord = {
      ...binding(token),
      method: request.method.toUpperCase(),
      path: request.path,
      body: bodyText(request.body),
      result: result ?? null,
    };
    await this.redis.set(this.key('result', id), JSON.stringify(record), 'EX', RESULT_TTL_SECONDS);
  }

  /**
   * Drops a pending change of this binding without making it: the user pressed Cancel (OCT-422).
   * Returns whether there was one.
   */
  async cancel(binding: ConfirmationBinding, id: string): Promise<boolean> {
    const key = this.key('pending', id);
    const raw = await this.redis.get(key);
    const record = raw ? (JSON.parse(raw) as PendingRecord) : null;
    if (!record || !sameBinding(record, binding)) return false;
    return (await this.redis.del(key)) === 1;
  }

  /**
   * Whether this user still has a change waiting in this organization through this client: made, cancelled
   * and expired ones don't count. The assistant's answer check uses it, so a card from an earlier message
   * is not prepared again (OCT-422).
   */
  async hasPending(binding: ConfirmationBinding): Promise<boolean> {
    const open = this.openKey(binding);
    await this.redis.zremrangebyscore(open, '-inf', String(Date.now()));
    const hashes = await this.redis.zrange(open, '0', '-1');
    if (hashes.length === 0) return false;
    return (await this.redis.exists(...hashes.map((hashed) => `mcp-confirm:pending:${hashed}`))) > 0;
  }

  private key(kind: 'pending' | 'result', id: string) {
    return `mcp-confirm:${kind}:${hash(id)}`;
  }

  private openKey({ userId, organizationId, clientId }: ConfirmationBinding) {
    return `mcp-confirm:open:${hash(`${userId}\n${organizationId}\n${clientId}`)}`;
  }
}

function binding(token: ConfirmationBinding): Binding {
  return { userId: token.userId, organizationId: token.organizationId, clientId: token.clientId };
}

function sameBinding(record: Binding, token: ConfirmationBinding) {
  return (
    record.userId === token.userId &&
    record.organizationId === token.organizationId &&
    record.clientId === token.clientId
  );
}

function sameRequest(record: { method: string; path: string; body: string }, request: McpWriteRequest) {
  return (
    record.method === request.method.toUpperCase() &&
    record.path === request.path &&
    record.body === bodyText(request.body)
  );
}

function view(id: string, record: PendingRecord): McpConfirmation {
  return {
    confirmationId: id,
    method: record.method as McpConfirmation['method'],
    path: record.path,
    body: JSON.parse(record.body) as Record<string, unknown>,
    summary: record.summary,
    expiresAt: new Date(record.expiresAt * 1000).toISOString(),
  };
}
