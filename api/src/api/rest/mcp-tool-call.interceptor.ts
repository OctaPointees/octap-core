import {
  HttpException,
  Injectable,
  Logger,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import { catchError, concatMap, from, map, throwError, type Observable } from 'rxjs';
import { McpToolCallsService, type McpToolCallWrite } from '#domain/mcp-auth/mcp-tool-calls.service.js';
import { elapsed, type ConsoleRequest } from './console-access.guard.js';

/**
 * The write fields of a confirmed MCP write (OCT-314), or undefined for any other request. The
 * target id is the route's parameter, or the created target's id in the answer; null when a failed
 * create has none. The idempotency key is the body's `idempotencyKey`, when the route takes one.
 */
export function writeOf(request: ConsoleRequest, result?: unknown): McpToolCallWrite | undefined {
  const write = request.mcpWrite;
  if (!write) return undefined;
  const { target } = write;
  const id = target.param
    ? request.params?.[target.param]
    : target.resultId
      ? field(result, target.resultId)
      : undefined;
  const key = field(request.body, 'idempotencyKey');
  return {
    targetType: target.type,
    targetId: typeof id === 'string' && id ? id : null,
    confirmationId: write.confirmationId,
    idempotencyKey: typeof key === 'string' && key ? key : null,
  };
}

function field(value: unknown, path: string): unknown {
  return path
    .split('.')
    .reduce<unknown>(
      (at, name) => (typeof at === 'object' && at !== null ? (at as Record<string, unknown>)[name] : undefined),
      value,
    );
}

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
          this.toolCalls.record(token, call, status, writeOf(request), elapsed(request)).catch((failure: unknown) => {
            this.logger.error(
              `Could not record MCP tool call ${call.id}: ${failure instanceof Error ? failure.message : String(failure)}`,
            );
          }),
        ).pipe(concatMap(() => throwError(() => error)));
      }),
      concatMap((value) => {
        if (recorded) return from([value]);
        recorded = true;
        return from(
          this.toolCalls.record(token, call, response.statusCode, writeOf(request, value), elapsed(request)),
        ).pipe(map(() => value));
      }),
    );
  }
}
