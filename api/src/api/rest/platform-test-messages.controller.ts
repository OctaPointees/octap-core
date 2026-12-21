import { Body, Controller, Get, Header, HttpCode, Ip, Post, Query, Req, UseGuards } from '@nestjs/common';
import type { SentTestCode, TestMessagePage, TestMessagesStatus, VerifyTestCodeResult } from '@octap/contracts';
import { TestMessagesService } from '#domain/otp/test-messages.service.js';
import { localeFrom } from '#domain/messages/locale.js';
import { Public } from '#infra/auth/public.decorator.js';
import { ConsoleAccessGuard, PlatformAdminOnly, type ConsoleRequest } from './console-access.guard.js';
import type { SendTestCodeBodyDto, TestMessageQueryDto, VerifyTestCodeBodyDto } from '../dto/console.dto.js';

/**
 * Test messages (OCT-423): with mock delivery (dev and staging), one-time codes are kept here instead
 * of being sent by SMS or email, and a System Admin reads them, sends a `TEST` code and checks it.
 * Without mock delivery every route but `status` is a 404. Static routes only.
 */
@Public()
@UseGuards(ConsoleAccessGuard)
@PlatformAdminOnly()
@Controller('v1/platform/test-messages')
export class PlatformTestMessagesController {
  constructor(private readonly testMessages: TestMessagesService) {}

  /** Whether codes are mock-delivered here, so the page knows whether to show anything. */
  @Get('status')
  @Header('Cache-Control', 'no-store')
  testMessagesStatus(): TestMessagesStatus {
    return this.testMessages.status();
  }

  /** The kept messages, newest first, with each code and where it stands. Kept a day. */
  @Get()
  @Header('Cache-Control', 'no-store')
  list(@Query() query: TestMessageQueryDto): Promise<TestMessagePage> {
    return this.testMessages.list(query);
  }

  /** Sends a `TEST` code to a phone number or an email address, under the usual limits. */
  @Post()
  @Header('Cache-Control', 'no-store')
  sendTestCode(@Req() req: ConsoleRequest, @Ip() ip: string, @Body() body: SendTestCodeBodyDto): Promise<SentTestCode> {
    return this.testMessages.send(body, req.consoleIdentity.user.id, localeFrom(req.headers['accept-language']), ip);
  }

  /** Checks a `TEST` code: right once, then used. */
  @Post('verify')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  verifyTestCode(@Body() body: VerifyTestCodeBodyDto): Promise<VerifyTestCodeResult> {
    return this.testMessages.verify(body);
  }
}
