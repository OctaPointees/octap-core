import { setRequestActor, setRequestMcpCall } from '#observability/request-context.js';
import {
  applyDecorators,
  CanActivate,
  ExecutionContext,
  BadRequestException,
  HttpException,
  Injectable,
  SetMetadata,
  UnauthorizedException,
  ForbiddenException,
  UseInterceptors,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  VERIFICATION_REQUIRED,
  type ConsoleIdentity,
  type McpTokenIntrospection,
  type VerificationRequiredError,
} from '@octap/contracts';
import { ConsoleIdentityService } from '#domain/identity/console-identity.service.js';
import { ConsoleSessionService } from '#domain/identity/console-session.service.js';
import { ConsoleEmailCodeService } from '#domain/identity/console-email-code.service.js';
import {
  emailCodeChangeOf,
  emailCodeEntryOf,
  emailCodeOnlyInConsole,
  emailCodeRequiredBody,
} from '#domain/identity/email-code-changes.js';
import { verificationAllows, verificationNeeded } from '#domain/identity/verification-required.js';
import { ekycConfigured } from '#infra/clients/ekyc/ekyc.client.js';
import {
  ASSISTANT_CONFIRMATION_HEADER,
  MCP_CONFIRMATION_HEADER,
  McpConfirmationService,
  type ConfirmationBinding,
  type McpConfirmationOutcome,
} from '#domain/mcp-auth/mcp-confirmation.service.js';
import {
  ASSISTANT_CLIENT_ID,
  MCP_READ_ONLY_ORGANIZATION_MESSAGE,
  MCP_READ_ONLY_PERSON_MESSAGE,
  MCP_TOKEN_PREFIX,
  MCP_WRITE_SCOPE,
  McpOAuthService,
  type McpReadOnlyReason,
} from '#domain/mcp-auth/mcp-oauth.service.js';
import { McpToolCallsService, type McpToolCallRef } from '#domain/mcp-auth/mcp-tool-calls.service.js';
import { McpConfirmationInterceptor } from './mcp-confirmation.interceptor.js';
import { requireConsoleHeader, sessionIdOf } from './console-session.cookie.js';

export interface ConsoleRequest {
  method?: string;
  /** The path without the query string (Express). */
  path?: string;
  body?: unknown;
  params?: Record<string, string | undefined>;
  headers: { authorization?: string; cookie?: string; [name: string]: string | string[] | undefined };
  /** HTTPS, as Express sees it behind `trust proxy`. */
  secure?: boolean;
  consoleIdentity: ConsoleIdentity;
  /** The console session's id (the cookie's value), when the request signed in with one. */
  consoleSessionId?: string;
  /**
   * Set when this request is a change `EMAIL_CODE_CHANGES` lists and the caller's code window is open,
   * so the route may act on it without asking again.
   */
  emailCodeVerified?: boolean;
  /** Set when the caller used an MCP access token rather than a Google ID token. */
  mcpToken?: McpTokenIntrospection;
  /** The MCP tool call the request serves (OCT-296), for `McpToolCallInterceptor` to record. */
  mcpCall?: McpToolCallRef;
  /**
   * Set on a confirmed write (OCT-314): an MCP host's, or the user's own Confirm on a change the
   * dashboard assistant prepared (OCT-422). For `McpConfirmationInterceptor`, with whose it is.
   */
  mcpConfirmation?: McpConfirmationOutcome;
  confirmationBinding?: ConfirmationBinding;
  /** When the guard saw the request (ms), for the trail's `duration_ms`. */
  mcpStartedAt?: number;
  /** Set on a confirmed MCP write: what it changes and the confirmation it used, for the trail (OCT-296). */
  mcpWrite?: McpWriteRef;
}

/**
 * What a write route changes, for the MCP tool-call trail. `type` uses the audit log's target types
 * (`campaign`, `api_key`, ...). The id is the route parameter `param`, or, for a route that
 * creates the target, the field `resultId` of its answer (a dotted path, e.g. `batch.id`).
 */
export interface McpWriteTarget {
  type: string;
  param?: string;
  resultId?: string;
}

/** A confirmed MCP write, as the guard saw it. */
export interface McpWriteRef {
  target: McpWriteTarget;
  confirmationId: string;
}
/** Ms since the guard saw the request; 0 when it didn't stamp it. */
export const elapsed = (request: Pick<ConsoleRequest, 'mcpStartedAt'>) =>
  request.mcpStartedAt === undefined ? 0 : Date.now() - request.mcpStartedAt;

export const PLATFORM_ADMIN_ONLY_KEY = 'console.platform-admin';
export const PlatformAdminOnly = () => SetMetadata(PLATFORM_ADMIN_ONLY_KEY, true);
export const MCP_WITHOUT_ORGANIZATION_KEY = 'console.mcp-without-organization';
/**
 * Lets an MCP access token reach a route that has no `:organizationId`. Only for routes that answer
 * from the token itself, never from the user's other organizations.
 */
export const McpWithoutOrganization = () => SetMetadata(MCP_WITHOUT_ORGANIZATION_KEY, true);
export const MCP_WRITABLE_KEY = 'console.mcp-writable';
export const MCP_WRITE_TARGET_KEY = 'console.mcp-write-target';
/**
 * Lets an MCP token with `mcp:write` make this change (OCT-314), once the user confirmed it: the
 * request must carry a confirmation id for exactly this request. Every other write refuses MCP tokens.
 * The route's own membership and persona checks still run. `target` names what it changes, for the
 * tool-call trail.
 */
export const McpWritable = (target: McpWriteTarget) =>
  applyDecorators(
    SetMetadata(MCP_WRITABLE_KEY, true),
    SetMetadata(MCP_WRITE_TARGET_KEY, target),
    UseInterceptors(McpConfirmationInterceptor),
  );
export const MCP_READ_ACTION_KEY = 'console.mcp-read-action';
/**
 * A POST that changes no business data (making a CSV download link): an MCP token reaches it like a
 * read, without `mcp:write` or a confirmation. Its own access checks still run.
 */
export const McpReadAction = () => SetMetadata(MCP_READ_ACTION_KEY, true);
export const MCP_PREPARE_KEY = 'console.mcp-prepare';
/** The route that stores a change to confirm: a write token reaches it without a confirmation. */
export const McpPrepare = () => SetMetadata(MCP_PREPARE_KEY, true);
export const MCP_OUTSIDE_TOOL_CALL_KEY = 'console.mcp-outside-tool-call';
/**
 * A route the MCP server calls for itself rather than for a tool (its token check on every MCP
 * request): it names no tool call and is not recorded as one (OCT-296).
 */
export const McpOutsideToolCall = () => SetMetadata(MCP_OUTSIDE_TOOL_CALL_KEY, true);

@Injectable()
export class ConsoleAccessGuard implements CanActivate {
  constructor(
    private readonly identity: ConsoleIdentityService,
    private readonly sessions: ConsoleSessionService,
    private readonly mcp: McpOAuthService,
    private readonly confirmations: McpConfirmationService,
    private readonly toolCalls: McpToolCallsService,
    private readonly reflector: Reflector,
    private readonly emailCodes: ConsoleEmailCodeService,
  ) {}
  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<ConsoleRequest>();
    const credential = /^Bearer (.+)$/i.exec(request.headers.authorization ?? '')?.[1];
    const flag = (key: string) =>
      this.reflector.getAllAndOverride<boolean>(key, [context.getHandler(), context.getClass()]) === true;
    const platformAdminOnly = flag(PLATFORM_ADMIN_ONLY_KEY);
    if (!credential) {
      // The console's own session (OCT-432), when no bearer credential is sent. A bearer one wins:
      // MCP tokens and the Google ID token keep working while the consoles move to sessions.
      const sessionId = sessionIdOf(request);
      if (!sessionId) throw new UnauthorizedException('Sign in to the console first');
      requireConsoleHeader(request);
      request.consoleIdentity = await this.sessions.authenticate(sessionId);
      request.consoleSessionId = sessionId;
      return this.afterConsoleSignIn(request, platformAdminOnly, flag);
    }
    if (credential.startsWith(MCP_TOKEN_PREFIX)) {
      request.mcpStartedAt = Date.now();
      const { identity, token, readOnlyBecause } = await this.mcp.authenticate(credential);
      // Every request a tool makes names its call, so each call leaves one record (OCT-296). A
      // refusal is recorded when the request names its call; one that names none is refused anyway.
      const outsideToolCall = flag(MCP_OUTSIDE_TOOL_CALL_KEY);
      let writable: boolean;
      try {
        writable = this.checkMcpReach(request, token, readOnlyBecause, platformAdminOnly, flag);
        requireVerified(request, identity);
      } catch (error) {
        const named = outsideToolCall ? undefined : this.toolCalls.namedCallOf(request.headers);
        if (named && error instanceof HttpException)
          await this.toolCalls.record(token, named, error.getStatus(), undefined, elapsed(request));
        throw error;
      }
      const call = outsideToolCall ? undefined : this.toolCalls.callOf(request.headers);
      // Last, once the call is named: a request refused above never uses up the user's confirmation.
      if (writable) {
        try {
          request.mcpConfirmation = await this.consumeConfirmation(request, token);
          request.confirmationBinding = token;
          request.mcpWrite = {
            target: this.reflector.getAllAndOverride<McpWriteTarget>(MCP_WRITE_TARGET_KEY, [
              context.getHandler(),
              context.getClass(),
            ]),
            confirmationId: request.headers[MCP_CONFIRMATION_HEADER] as string,
          };
        } catch (error) {
          if (call && error instanceof HttpException)
            await this.toolCalls.record(token, call, error.getStatus(), undefined, elapsed(request));
          throw error;
        }
      }
      request.consoleIdentity = identity;
      request.mcpToken = token;
      request.mcpCall = call;
      setRequestActor({ type: 'USER', id: identity.user.id });
      if (call) setRequestMcpCall({ callId: call.id, tool: call.tool, client: this.mcp.clientNameOf(token.clientId) });
      return true;
    }
    request.consoleIdentity = await this.identity.authenticate(credential);
    return this.afterConsoleSignIn(request, platformAdminOnly, flag);
  }

  /** A user signed in to the console, with Google or with a console session: the same checks. */
  private async afterConsoleSignIn(
    request: ConsoleRequest,
    platformAdminOnly: boolean,
    flag: (key: string) => boolean,
  ): Promise<true> {
    setRequestActor({ type: 'USER', id: request.consoleIdentity.user.id });
    if (platformAdminOnly && request.consoleIdentity.user.systemRole !== 'SYSTEM_ADMIN')
      throw new ForbiddenException('System Admin access is required');
    requireVerified(request, request.consoleIdentity);
    await this.requireEmailCode(request);
    const assistantConfirmation = request.headers[ASSISTANT_CONFIRMATION_HEADER];
    if (assistantConfirmation !== undefined)
      await this.consumeAssistantConfirmation(request, assistantConfirmation, flag(MCP_WRITABLE_KEY));
    return true;
  }

  /**
   * A change that affects the business's customers (`EMAIL_CODE_CHANGES`) needs a code from the
   * user's own sign-in email first, checked within the last `EMAIL_CODE_WINDOW_MS`, in this session
   * and for this business. Without it the request is refused before anything runs.
   */
  private async requireEmailCode(request: ConsoleRequest) {
    const organizationId = request.params?.organizationId;
    if (organizationId === undefined) return;
    const entry = emailCodeEntryOf(request.method, request.path, organizationId, request.body);
    if (entry === undefined || entry.noCodeInConsole) return;
    // Someone outside the business, or a Business Developer making an Owner-only change, gets the
    // route's own refusal, not an offer of a code.
    const id = organizationId.toLowerCase();
    const membership = request.consoleIdentity.organizations.find((org) => org.organizationId.toLowerCase() === id);
    if (!membership || (entry.ownerOnly && membership.persona !== 'BUSINESS_OWNER')) return;
    const holder = { identity: request.consoleIdentity, sessionId: request.consoleSessionId };
    if (await this.emailCodes.isOpen(holder, organizationId)) {
      // The route may rely on it (the budget cap applies at once only with a code checked).
      request.emailCodeVerified = true;
      return;
    }
    throw new ForbiddenException(emailCodeRequiredBody(entry.name));
  }

  /**
   * The user pressed Confirm on a change the dashboard assistant prepared (OCT-422): their own console
   * request, signed in with Google, carries the confirmation. It works once, for exactly the change
   * prepared for this user and organization by the assistant; the route's own membership and persona
   * checks still run, and the audit log names the user, as for any console change.
   */
  private async consumeAssistantConfirmation(request: ConsoleRequest, id: string | string[], writable: boolean) {
    if (typeof id !== 'string' || !id) throw new BadRequestException('X-Assistant-Confirmation must be one id');
    const organizationId = request.params?.organizationId;
    if (!writable || organizationId === undefined)
      throw new BadRequestException('This route makes no change the assistant can prepare');
    const binding: ConfirmationBinding = {
      userId: request.consoleIdentity.user.id,
      organizationId,
      clientId: ASSISTANT_CLIENT_ID,
    };
    request.mcpConfirmation = await this.confirmations.consume(
      binding,
      { method: request.method ?? '', path: request.path ?? '', body: request.body },
      id,
    );
    request.confirmationBinding = binding;
  }

  /**
   * An MCP token reaches one organization as one persona, and writes only where a route opts in,
   * with `mcp:write` and the user's confirmation (OCT-314). The membership and persona checks
   * behind each route still run; this only narrows what the token can reach. Returns whether the
   * request is a write that needs a confirmation. A write without `mcp:write` says why: an Owner made
   * MCP read-only (signing in again won't help), or the host never asked to make changes.
   */
  private checkMcpReach(
    request: ConsoleRequest,
    token: McpTokenIntrospection,
    readOnlyBecause: McpReadOnlyReason | null,
    platformAdminOnly: boolean,
    flag: (key: string) => boolean,
  ): boolean {
    const writing = request.method !== 'GET' && request.method !== 'HEAD' && !flag(MCP_READ_ACTION_KEY);
    const writable = writing && flag(MCP_WRITABLE_KEY);
    if (writing) {
      if (!writable && !flag(MCP_PREPARE_KEY)) throw new ForbiddenException('MCP access cannot make this change');
      const organizationId = request.params?.organizationId;
      const change =
        organizationId === undefined
          ? undefined
          : emailCodeChangeOf(request.method, request.path, organizationId, request.body);
      if (change !== undefined) throw new ForbiddenException(emailCodeOnlyInConsole(change));
      if (!token.scopes.includes(MCP_WRITE_SCOPE)) {
        if (readOnlyBecause === 'ORGANIZATION') throw new ForbiddenException(MCP_READ_ONLY_ORGANIZATION_MESSAGE);
        if (readOnlyBecause === 'PERSON') throw new ForbiddenException(MCP_READ_ONLY_PERSON_MESSAGE);
        throw new ForbiddenException(
          'This MCP connection is read-only. Sign in again from your MCP client and allow it to make changes.',
        );
      }
    }
    if (platformAdminOnly) throw new ForbiddenException('MCP access cannot reach platform administration');
    // Deny by default: a route without `:organizationId` can answer across all the user's
    // organizations (e.g. `organization-requests`), which a token bound to one must not read.
    const organizationId = request.params?.organizationId;
    if (organizationId === undefined) {
      if (!flag(MCP_WITHOUT_ORGANIZATION_KEY))
        throw new ForbiddenException('MCP access only reaches routes of its own organization');
    } else if (organizationId !== token.organizationId)
      throw new ForbiddenException('This MCP access token is for another organization');
    return writable;
  }

  /** The user's confirmation of exactly this change (OCT-314); refused without one. */
  private async consumeConfirmation(request: ConsoleRequest, token: McpTokenIntrospection) {
    // The dashboard assistant prepares changes but never makes one: the user confirms it in the chat
    // with their own sign-in (OCT-422), so the model can't, whatever it is told.
    if (token.clientId === ASSISTANT_CLIENT_ID)
      throw new ForbiddenException('The assistant cannot make a change: the user confirms it in the chat.');
    const confirmationId = request.headers[MCP_CONFIRMATION_HEADER];
    if (typeof confirmationId !== 'string' || !confirmationId)
      throw new ForbiddenException('An MCP change must be confirmed by the user first: prepare it, then confirm it.');
    return this.confirmations.consume(
      token,
      { method: request.method ?? '', path: request.path ?? '', body: request.body },
      confirmationId,
    );
  }
}

/**
 * An active organization that isn't verified yet opens only its own verification, closing and founder
 * change from the console
 * (`verification-required.ts`), for its Owner and its Business Developers alike, and over MCP too.
 * Someone outside the organization gets the route's own refusal instead. Where eKYC isn't set up
 * (`EKYC_URL`), there is nothing to verify with: a System Admin's approval is the only check, and
 * nothing is blocked.
 */
export function requireVerified(
  request: Pick<ConsoleRequest, 'method' | 'path' | 'params' | 'body'>,
  identity: ConsoleIdentity,
  eKycSetUp: () => boolean = ekycConfigured,
) {
  const organizationId = request.params?.organizationId;
  if (organizationId === undefined || !eKycSetUp()) return;
  const id = organizationId.toLowerCase();
  const membership = identity.organizations.find((org) => org.organizationId.toLowerCase() === id);
  if (
    !membership ||
    verificationAllows(membership.verificationStatus, request.method, request.path, organizationId, request.body)
  )
    return;
  const body: VerificationRequiredError = {
    statusCode: 403,
    error: 'Forbidden',
    code: VERIFICATION_REQUIRED,
    message: verificationNeeded(membership.verificationStatus),
    verificationStatus: membership.verificationStatus,
  };
  throw new ForbiddenException(body);
}
