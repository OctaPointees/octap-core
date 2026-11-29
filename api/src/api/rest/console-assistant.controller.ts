import {
  Body,
  Controller,
  ForbiddenException,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { AssistantStreamEvent } from '@octap/contracts';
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
  constructor(private readonly assistant: AssistantService) {}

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
