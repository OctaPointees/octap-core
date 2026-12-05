import {
  HttpException,
  Injectable,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import { catchError, from, mergeMap, of, throwError, type Observable } from 'rxjs';
import { McpConfirmationService } from '#domain/mcp-auth/mcp-confirmation.service.js';
import type { ConsoleRequest } from './console-access.guard.js';

/**
 * The second half of a confirmed MCP write (OCT-314); `ConsoleAccessGuard` did the first. A retry of a
 * change already made gets its first answer without running the handler again; a new change runs once
 * and its answer is kept for such a retry. The same holds for a Google console request that carries the
 * user's Confirm of a change the dashboard assistant prepared (OCT-422); any other passes through untouched.
 */
@Injectable()
export class McpConfirmationInterceptor implements NestInterceptor {
  constructor(private readonly confirmations: McpConfirmationService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const request = context.switchToHttp().getRequest<ConsoleRequest>();
    const outcome = request.mcpConfirmation;
    const binding = request.confirmationBinding;
    if (!outcome || !binding) return next.handle();
    if (outcome.kind === 'replay') return of(outcome.body);
    const write = { method: request.method ?? '', path: request.path ?? '', body: request.body };
    return next.handle().pipe(
      mergeMap((body: unknown) =>
        from(this.confirmations.storeResult(binding, write, outcome.id, body).then(() => body)),
      ),
      // Refused (a 4xx: the route's checks, a duplicate code, a persona): nothing was made, so the change
      // goes back to pending and the user sees the real reason, not "already made", on the next press.
      // A 5xx may come after the change was made, so it stays used.
      catchError((error: unknown) => {
        if (!(error instanceof HttpException) || error.getStatus() >= 500) return throwError(() => error);
        return from(this.confirmations.restore(outcome.id, outcome.taken).catch(() => undefined)).pipe(
          mergeMap(() => throwError(() => error)),
        );
      }),
    );
  }
}
