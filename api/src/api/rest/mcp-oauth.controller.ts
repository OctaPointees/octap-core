import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type {
  McpConfirmation,
  McpConfirmationInput,
  McpConnectionList,
  McpConnectionsSignedOut,
  McpTokenIntrospection,
} from '@octap/contracts';
import type { McpConnectionListQueryDto } from '../dto/console.dto.js';
import { McpConfirmationService } from '#domain/mcp-auth/mcp-confirmation.service.js';
import { Public } from '#infra/auth/public.decorator.js';
import { PublicRateLimitGuard } from '#infra/auth/public-rate-limit.guard.js';
import {
  McpOAuthService,
  OAuthProtocolError,
  type AuthorizationParams,
  type AuthorizationStep,
} from '#domain/mcp-auth/mcp-oauth.service.js';
import {
  ConsoleAccessGuard,
  McpOutsideToolCall,
  McpPrepare,
  McpWithoutOrganization,
  type ConsoleRequest,
} from './console-access.guard.js';
import { renderAuthorizationError, renderAuthorizationPage } from './mcp-oauth.page.js';

/** The part of Express's response the sign-in page sets its status through. */
interface StatusResponse {
  status(code: number): unknown;
}

/**
 * OAuth 2.1 authorization server for MCP hosts (OCT-293). Public by design: these routes are how a
 * host gets a credential in the first place. All but metadata are rate limited per client IP.
 */
@Public()
@Controller()
export class McpOAuthController {
  constructor(private readonly oauth: McpOAuthService) {}

  @Get('.well-known/oauth-authorization-server')
  metadata() {
    return this.oauth.metadata();
  }

  @Post('oauth/register')
  @UseGuards(PublicRateLimitGuard)
  @Header('Cache-Control', 'no-store')
  register(@Body() body: Record<string, unknown>) {
    return this.oauth.register(body);
  }

  /** The sign-in page (HTML). An invalid request gets an error page, never a redirect to an unverified URI. */
  @Get('oauth/authorize')
  @UseGuards(PublicRateLimitGuard)
  @Header('Cache-Control', 'no-store')
  @Header('Content-Type', 'text/html; charset=utf-8')
  @Header('X-Frame-Options', 'DENY')
  @Header('Content-Security-Policy', "frame-ancestors 'none'")
  @Header('Referrer-Policy', 'no-referrer')
  async authorize(
    @Query() query: AuthorizationParams,
    @Res({ passthrough: true }) response: StatusResponse,
  ): Promise<string> {
    try {
      return renderAuthorizationPage(await this.oauth.startAuthorization(query));
    } catch (error) {
      if (!(error instanceof OAuthProtocolError)) throw error;
      response.status(400);
      return renderAuthorizationError((error.getResponse() as { error_description: string }).error_description);
    }
  }

  @Post('oauth/authorize/google')
  @UseGuards(PublicRateLimitGuard)
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  google(@Body() body: { requestId?: string; credential?: string }): Promise<AuthorizationStep> {
    return this.oauth.completeGoogleSignIn(body?.requestId, body?.credential);
  }

  @Post('oauth/authorize/organization')
  @UseGuards(PublicRateLimitGuard)
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  /** `allowWrite`: the user ticked "Also allow it to make changes" on this step. */
  organization(
    @Body() body: { requestId?: string; organizationId?: string; allowWrite?: boolean },
  ): Promise<AuthorizationStep> {
    return this.oauth.chooseOrganization(body?.requestId, body?.organizationId, body?.allowWrite);
  }

  @Post('oauth/token')
  @UseGuards(PublicRateLimitGuard)
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  token(@Body() body: Record<string, unknown>) {
    return this.oauth.exchangeCode(body);
  }

  @Post('oauth/revoke')
  @UseGuards(PublicRateLimitGuard)
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  revoke(@Body() body: Record<string, unknown>) {
    return this.oauth.revoke(body);
  }
}

/** What an MCP access token is bound to, for the MCP server to check on every request. */
@Public()
@UseGuards(ConsoleAccessGuard)
@Controller('v1/console/mcp')
export class ConsoleMcpTokenController {
  @Get('token')
  @McpWithoutOrganization()
  @McpOutsideToolCall()
  @Header('Cache-Control', 'no-store')
  token(@Req() request: ConsoleRequest): McpTokenIntrospection {
    if (!request.mcpToken) throw new OAuthProtocolError('invalid_token', 'An MCP access token is required', 401);
    return request.mcpToken;
  }
}

/**
 * Changes an MCP host prepares for the user to confirm (OCT-314). Only an MCP token with `mcp:write`
 * reaches these: a Google console session makes its changes directly. Preparing changes nothing.
 */
@Public()
@UseGuards(ConsoleAccessGuard)
@Controller('v1/console/organizations/:organizationId/mcp/confirmations')
export class ConsoleMcpConfirmationsController {
  constructor(private readonly confirmations: McpConfirmationService) {}

  @Post()
  @McpPrepare()
  @Header('Cache-Control', 'no-store')
  prepare(
    @Req() request: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Body() body: McpConfirmationInput,
  ): Promise<McpConfirmation> {
    return this.confirmations.prepare(mcpToken(request), organizationId, body);
  }

  @Get(':confirmationId')
  @Header('Cache-Control', 'no-store')
  read(@Req() request: ConsoleRequest, @Param('confirmationId') confirmationId: string): Promise<McpConfirmation> {
    return this.confirmations.get(mcpToken(request), confirmationId);
  }
}

function mcpToken(request: ConsoleRequest): McpTokenIntrospection {
  if (!request.mcpToken) throw new OAuthProtocolError('invalid_token', 'An MCP access token is required', 401);
  return request.mcpToken;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The MCP hosts signed in as the current user, and signing them out (OCT-305). Google console
 * sign-in only: an MCP token can neither read these (no `:organizationId`, and no
 * `@McpWithoutOrganization()`) nor sign anything out (these routes don't opt in to MCP writes).
 */
@Public()
@UseGuards(ConsoleAccessGuard)
@Controller('v1/console/mcp/connections')
export class ConsoleMcpConnectionsController {
  constructor(private readonly oauth: McpOAuthService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  list(@Req() request: ConsoleRequest, @Query() query: McpConnectionListQueryDto): Promise<McpConnectionList> {
    const unknown = Object.keys(query).filter((key) => key !== 'organizationId');
    if (unknown.length) throw new BadRequestException(`Unsupported query fields: ${unknown.join(', ')}`);
    const { organizationId } = query;
    if (organizationId !== undefined && (typeof organizationId !== 'string' || !UUID.test(organizationId)))
      throw new BadRequestException('organizationId must be a UUID');
    return this.oauth.listConnections(request.consoleIdentity.user.id, organizationId);
  }

  @Delete(':connectionId')
  @HttpCode(200)
  async signOut(
    @Req() request: ConsoleRequest,
    @Param('connectionId') connectionId: string,
  ): Promise<McpConnectionsSignedOut> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(connectionId)) throw new NotFoundException('No such MCP connection.');
    await this.oauth.signOutConnection(request.consoleIdentity.user.id, connectionId);
    return { signedOut: 1 };
  }

  @Delete()
  @HttpCode(200)
  signOutAll(@Req() request: ConsoleRequest): Promise<McpConnectionsSignedOut> {
    return this.oauth.signOutAllConnections(request.consoleIdentity.user.id);
  }
}
