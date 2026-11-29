import { setRequestActor } from '#observability/request-context.js';
import {
  CanActivate,
  ExecutionContext,
  HttpException,
  Injectable,
  SetMetadata,
  UnauthorizedException,
  ForbiddenException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { ConsoleIdentity, McpTokenIntrospection } from '@octap/contracts';
import { ConsoleIdentityService } from '#domain/identity/console-identity.service.js';
import { MCP_TOKEN_PREFIX, McpOAuthService } from '#domain/mcp-auth/mcp-oauth.service.js';
import { McpToolCallsService, type McpToolCallRef } from '#domain/mcp-auth/mcp-tool-calls.service.js';

export interface ConsoleRequest {
  method?: string;
  params?: Record<string, string | undefined>;
  headers: { authorization?: string; [name: string]: string | string[] | undefined };
  consoleIdentity: ConsoleIdentity;
  /** Set when the caller used an MCP access token rather than a Google ID token. */
  mcpToken?: McpTokenIntrospection;
  /** The MCP tool call the request serves (OCT-296), for `McpToolCallInterceptor` to record. */
  mcpCall?: McpToolCallRef;
}
export const PLATFORM_ADMIN_ONLY_KEY = 'console.platform-admin';
export const PlatformAdminOnly = () => SetMetadata(PLATFORM_ADMIN_ONLY_KEY, true);
export const MCP_WITHOUT_ORGANIZATION_KEY = 'console.mcp-without-organization';
/**
 * Lets an MCP access token reach a route that has no `:organizationId`. Only for routes that answer
 * from the token itself, never from the user's other organizations.
 */
export const McpWithoutOrganization = () => SetMetadata(MCP_WITHOUT_ORGANIZATION_KEY, true);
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
    private readonly mcp: McpOAuthService,
    private readonly toolCalls: McpToolCallsService,
    private readonly reflector: Reflector,
  ) {}
  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<ConsoleRequest>();
    const credential = /^Bearer (.+)$/i.exec(request.headers.authorization ?? '')?.[1];
    if (!credential) throw new UnauthorizedException('Google ID token is required');
    const flag = (key: string) =>
      this.reflector.getAllAndOverride<boolean>(key, [context.getHandler(), context.getClass()]) === true;
    const platformAdminOnly = flag(PLATFORM_ADMIN_ONLY_KEY);
    if (credential.startsWith(MCP_TOKEN_PREFIX)) {
      const { identity, token } = await this.mcp.authenticate(credential);
      // Every request a tool makes names its call, so each call leaves one record (OCT-296). A
      // refusal is recorded when the request names its call; one that names none is refused anyway.
      const outsideToolCall = flag(MCP_OUTSIDE_TOOL_CALL_KEY);
      try {
        this.checkMcpReach(request, token, platformAdminOnly, flag);
      } catch (error) {
        const named = outsideToolCall ? undefined : this.toolCalls.namedCallOf(request.headers);
        if (named && error instanceof HttpException) await this.toolCalls.record(token, named, error.getStatus());
        throw error;
      }
      const call = outsideToolCall ? undefined : this.toolCalls.callOf(request.headers);
      request.consoleIdentity = identity;
      request.mcpToken = token;
      request.mcpCall = call;
      setRequestActor({ type: 'USER', id: identity.user.id });
      return true;
    }
    request.consoleIdentity = await this.identity.authenticate(credential);
    setRequestActor({ type: 'USER', id: request.consoleIdentity.user.id });
    if (platformAdminOnly && request.consoleIdentity.user.systemRole !== 'SYSTEM_ADMIN')
      throw new ForbiddenException('System Admin access is required');
    return true;
  }

  /**
   * An MCP token reads one organization as one persona, and never writes: the membership and
   * persona checks behind each route still run, this only narrows what the token can reach.
   */
  private checkMcpReach(
    request: ConsoleRequest,
    token: McpTokenIntrospection,
    platformAdminOnly: boolean,
    flag: (key: string) => boolean,
  ) {
    if (request.method !== 'GET' && request.method !== 'HEAD') throw new ForbiddenException('MCP access is read-only');
    if (platformAdminOnly) throw new ForbiddenException('MCP access cannot reach platform administration');
    // Deny by default: a route without `:organizationId` can answer across all the user's
    // organizations (e.g. `organization-requests`), which a token bound to one must not read.
    const organizationId = request.params?.organizationId;
    if (organizationId === undefined) {
      if (!flag(MCP_WITHOUT_ORGANIZATION_KEY))
        throw new ForbiddenException('MCP access only reaches routes of its own organization');
    } else if (organizationId !== token.organizationId)
      throw new ForbiddenException('This MCP access token is for another organization');
  }
}
