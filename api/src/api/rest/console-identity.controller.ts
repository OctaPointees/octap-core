import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  Post,
  Req,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import type { ConsoleIdentity } from '@octap/contracts';
import { Public } from '#infra/auth/public.decorator.js';
import { ConsoleIdentityService } from '#domain/identity/console-identity.service.js';
import { ConsoleSessionService } from '#domain/identity/console-session.service.js';
import { MCP_TOKEN_PREFIX, McpOAuthService } from '#domain/mcp-auth/mcp-oauth.service.js';
import type { ConsoleGoogleLoginBodyDto } from '../dto/console.dto.js';
import {
  clearSessionCookie,
  requireConsoleHeader,
  sessionIdOf,
  setSessionCookie,
  type CookieRequest,
  type CookieResponse,
} from './console-session.cookie.js';

/** These routes verify Google credentials and console sessions directly, never merchant API keys. */
@Public()
@Controller('v1/console')
export class ConsoleIdentityController {
  constructor(
    private readonly identity: ConsoleIdentityService,
    private readonly sessions: ConsoleSessionService,
    private readonly mcp: McpOAuthService,
  ) {}

  /**
   * Verifies the Google ID token and starts a console session (OCT-432): the answer sets its
   * `HttpOnly` cookie, so a reload or a new tab stays signed in without Google. The identity's
   * `expiresAt` is when the session ends without activity.
   */
  @Post('auth/google')
  @Header('Cache-Control', 'no-store')
  async login(
    @Body() body: ConsoleGoogleLoginBodyDto,
    @Req() request: CookieRequest,
    @Res({ passthrough: true }) response: CookieResponse,
  ): Promise<ConsoleIdentity> {
    if (typeof body?.idToken !== 'string') throw new BadRequestException('idToken is required');
    const session = await this.sessions.create(await this.identity.authenticate(body.idToken));
    setSessionCookie(response, request, session.id, session.maxAgeMs);
    return session.identity;
  }

  /** Ends the console session and clears its cookie, whether or not one was open. */
  @Post('auth/sign-out')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async signOut(
    @Req() request: CookieRequest,
    @Res({ passthrough: true }) response: CookieResponse,
  ): Promise<{ signedOut: true }> {
    const sessionId = sessionIdOf(request);
    if (sessionId) {
      requireConsoleHeader(request);
      await this.sessions.end(sessionId);
    }
    clearSessionCookie(response, request);
    return { signedOut: true };
  }

  /**
   * The signed-in user: from a bearer credential when one is sent, else from the console session.
   * With an MCP access token, the identity lists only the organization the token is bound to.
   */
  @Get('me')
  @Header('Cache-Control', 'no-store')
  async me(
    @Req() request: CookieRequest,
    // Read here, not by a guard: the OpenAPI document marks a public route that reads it as a console route.
    @Headers('authorization') authorization?: string,
  ): Promise<ConsoleIdentity> {
    if (authorization?.startsWith('Bearer ')) {
      const credential = authorization.slice(7);
      if (credential.startsWith(MCP_TOKEN_PREFIX)) return (await this.mcp.authenticate(credential)).identity;
      return this.identity.authenticate(credential);
    }
    const sessionId = sessionIdOf(request);
    if (!sessionId) throw new UnauthorizedException('Sign in to the console first');
    requireConsoleHeader(request);
    return this.sessions.authenticate(sessionId);
  }
}
