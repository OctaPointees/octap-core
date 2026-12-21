import { Body, Controller, Header, HttpCode, Param, ParseUUIDPipe, Post, Req, UseGuards } from '@nestjs/common';
import type { EmailCodeSent, EmailCodeVerified } from '@octap/contracts';
import { ConsoleEmailCodeService } from '#domain/identity/console-email-code.service.js';
import { localeFrom } from '#domain/messages/locale.js';
import { Public } from '#infra/auth/public.decorator.js';
import { ConsoleAccessGuard, type ConsoleRequest } from './console-access.guard.js';
import type { EmailCodeCheckBodyDto } from '../dto/console.dto.js';

/**
 * A code from the console user's own sign-in email, before a change that affects the business's
 * customers. Such a change answers 403 `EMAIL_CODE_REQUIRED` until a right code was sent here; then
 * it, and others like it, go through for 10 minutes in this session, for this business. Console
 * sign-in only: an MCP token reaches neither route, so an AI app can't pass a code along.
 */
@Public()
@UseGuards(ConsoleAccessGuard)
@Controller('v1/console/organizations/:organizationId')
export class ConsoleEmailCodeController {
  constructor(private readonly emailCodes: ConsoleEmailCodeService) {}

  /** Sends a 6-digit code to the user's own sign-in email: valid 5 minutes, once. */
  @Post('verification-code')
  @Header('Cache-Control', 'no-store')
  sendEmailCode(
    @Req() req: ConsoleRequest & { ip?: string },
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
  ): Promise<EmailCodeSent> {
    return this.emailCodes.send(
      req.consoleIdentity,
      organizationId,
      localeFrom(req.headers['accept-language']),
      req.ip,
    );
  }

  /** Checks the code. A wrong, expired or used one is a 400. */
  @Post('verification')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  verifyEmailCode(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Body() body: EmailCodeCheckBodyDto,
  ): Promise<EmailCodeVerified> {
    return this.emailCodes.verify(
      { identity: req.consoleIdentity, sessionId: req.consoleSessionId },
      organizationId,
      body?.code,
    );
  }
}
