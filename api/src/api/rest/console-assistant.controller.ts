import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Header,
  HttpCode,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { AssistantConfirmationCancelled, AssistantStreamEvent, McpConfirmation } from '@octap/contracts';
import { ASSISTANT_CLIENT_ID } from '#domain/mcp-auth/mcp-oauth.service.js';
import { McpConfirmationService, type ConfirmationBinding } from '#domain/mcp-auth/mcp-confirmation.service.js';
import { AssistantService } from '#domain/assistant/assistant.service.js';
import { Public } from '#infra/auth/public.decorator.js';
import { ConsoleAccessGuard, type ConsoleRequest } from './console-access.guard.js';
import { EventStream } from './event-stream.decorator.js';
import type { AssistantMessageBodyDto } from '../dto/assistant.dto.js';
import { RequiresFeature } from '#infra/auth/requires-feature.decorator.js';
import { LicenseFeatureGuard } from './license-feature.guard.js';

/** How often an idle answer stream gets an SSE comment. */
export const HEARTBEAT_MS = 15_000;

/** The part of Express's response a server-sent event stream needs. */
interface StreamResponse {
  status(code: number): unknown;
  setHeader(name: string, value: string): unknown;
  flushHeaders(): void;
  write(chunk: string): boolean;
  end(): void;
  on(event: 'close', listener: () => void): unknown;
  writableEnded: boolean;
}

/**
 * The dashboard assistant (OCT-308): Owner or Business Developer of the organization, signed in to
 * the console with Google. An MCP access token is refused: the assistant issues its own.
 */
@Public()
@UseGuards(ConsoleAccessGuard)
@Controller('v1/console/organizations/:organizationId/assistant')
export class ConsoleAssistantController {
  constructor(
    private readonly assistant: AssistantService,
    private readonly confirmations: McpConfirmationService,
  ) {}

  /**
   * A change the assistant prepared for this user in this organization and the user hasn't confirmed
   * or cancelled yet (OCT-422): its summary, when it expires, and the exact request that Confirm sends,
   * with the `X-Assistant-Confirmation` header. 404 once it is made, cancelled or expired.
   */
  @Get('confirmations/:confirmationId')
  @Header('Cache-Control', 'no-store')
  async confirmation(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('confirmationId') confirmationId: string,
  ): Promise<McpConfirmation> {
    return this.confirmations.get(this.bindingOf(req, organizationId), confirmationId);
  }

  /** The user pressed Cancel (OCT-422): the prepared change is dropped and can't be made any more. */
  @Delete('confirmations/:confirmationId')
  @HttpCode(200)
  async cancelConfirmation(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('confirmationId') confirmationId: string,
  ): Promise<AssistantConfirmationCancelled> {
    if (!(await this.confirmations.cancel(this.bindingOf(req, organizationId), confirmationId)))
      throw new NotFoundException('No pending change with this id. It was already made, cancelled or expired.');
    return { confirmationId, cancelled: true };
  }

  /** Only the user, signed in with Google, sees or cancels what the assistant prepared for them. */
  private bindingOf(req: ConsoleRequest, organizationId: string): ConfirmationBinding {
    if (req.mcpToken) throw new ForbiddenException('Sign in to the console to confirm or cancel a change');
    return { userId: req.consoleIdentity.user.id, organizationId, clientId: ASSISTANT_CLIENT_ID };
  }

  /**
   * Answers one message as a stream (`text/event-stream`) of `AssistantStreamEvent`s. Settings, body,
   * membership and rate-limit errors come back as plain JSON errors before the stream starts.
   */
  @Post('messages')
  @RequiresFeature('assistant')
  @UseGuards(LicenseFeatureGuard)
  @HttpCode(200)
  @EventStream({
    description:
      'Server-Sent Events. Each message: `event` its type, `data` an `AssistantStreamEvent` ' +
      '(`@octap/contracts`) as JSON. Settings, body, membership and rate-limit errors come back as ' +
      'JSON errors before the stream starts.',
  })
  async message(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Body() body: AssistantMessageBodyDto,
    @Res() res: StreamResponse,
  ): Promise<void> {
    // Defence in depth: `ConsoleAccessGuard` already refuses an MCP token on this POST (the route
    // doesn't opt in to MCP writes), so this line is not what blocks it today.
    if (req.mcpToken) throw new ForbiddenException('Sign in to the console to use the assistant');

    // Listen before `prepare`, so a client that leaves while the turn is being prepared still aborts
    // it; `stream` then starts no model call.
    const abort = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) abort.abort();
    });
    const turn = await this.assistant.prepare(req.consoleIdentity, organizationId, body);

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Connection', 'keep-alive');
    // Proxies such as nginx would otherwise hold the stream until it ends.
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    const send = (event: AssistantStreamEvent) => res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    // A long turn can stay silent past a proxy's idle timeout (Cloudflare's is about 100 s); an SSE
    // comment keeps the connection open and clients ignore it.
    const heartbeat = setInterval(() => {
      if (!res.writableEnded) res.write(':\n\n');
    }, HEARTBEAT_MS);
    try {
      for await (const event of this.assistant.stream(turn, abort.signal)) send(event);
    } finally {
      clearInterval(heartbeat);
    }
    res.end();
  }
}
