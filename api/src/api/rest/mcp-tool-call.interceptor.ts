import {
  HttpException,
  Injectable,
  Logger,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import { catchError, concatMap, from, map, throwError, type Observable } from 'rxjs';
import { McpToolCallsService } from '#domain/mcp-auth/mcp-tool-calls.service.js';
import type { ConsoleRequest } from './console-access.guard.js';

/**
 * Records the outcome of every request an MCP tool call makes (OCT-296), before Core answers it.
 * `ConsoleAccessGuard` has already recorded a request it refused; this covers the rest: the route's
 * answer, or the error it threw (a persona check, a 404). Requests without an MCP token pass through.
 *
 * Fails closed: a read whose record can't be written fails instead of answering. A failed request
 * whose record can't be written still fails with its own error.
 */
@Injectable()
export class McpToolCallInterceptor implements NestInterceptor {
  private readonly logger = new Logger(McpToolCallInterceptor.name);

  constructor(private readonly toolCalls: McpToolCallsService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    const request = context.switchToHttp().getRequest<ConsoleRequest>();
    const { mcpToken: token, mcpCall: call } = request;
    if (!token || !call) return next.handle();
    const response = context.switchToHttp().getResponse<{ statusCode: number }>();
    // A stream (the console event stream) emits many values: its call is recorded on the first.
    let recorded = false;
    return next.handle().pipe(
      catchError((error: unknown) => {
        const status = error instanceof HttpException ? error.getStatus() : 500;
        return from(
          this.toolCalls.record(token, call, status).catch((failure: unknown) => {
            this.logger.error(
              `Could not record MCP tool call ${call.id}: ${failure instanceof Error ? failure.message : String(failure)}`,
            );
          }),
        ).pipe(concatMap(() => throwError(() => error)));
      }),
      concatMap((value) => {
        if (recorded) return from([value]);
        recorded = true;
        return from(this.toolCalls.record(token, call, response.statusCode)).pipe(map(() => value));
      }),
    );
  }
}
