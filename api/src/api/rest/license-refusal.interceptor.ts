import { Injectable, Logger, type CallHandler, type ExecutionContext, type NestInterceptor } from '@nestjs/common';
import { catchError, concatMap, from, throwError, type Observable } from 'rxjs';
import { LicenseService } from '#domain/licensing/license.service.js';
import { LicenseLimitError } from '#infra/db/repositories/license-enforcement.js';

/**
 * Counts every request refused with 402 for a used-up limit or an expired license, per organization
 * and license month (OCT-346), so the System Admin sees who is turning customers away. A refusal is
 * thrown inside the request's transaction, which rolls back and would take a count written there
 * with it; by the time the error reaches this interceptor it has, so the count goes in its own
 * transaction. The client always gets the original 402: a count that can't be written is logged.
 */
@Injectable()
export class LicenseRefusalInterceptor implements NestInterceptor {
  private readonly logger = new Logger(LicenseRefusalInterceptor.name);

  constructor(private readonly licenses: LicenseService) {}

  intercept(_context: ExecutionContext, next: CallHandler): Observable<unknown> {
    return next.handle().pipe(
      catchError((error: unknown) => {
        if (!(error instanceof LicenseLimitError) || !error.organizationId) return throwError(() => error);
        return from(
          this.licenses.recordRefusal(error.organizationId, error.body).catch((failure: unknown) => {
            this.logger.error(
              `Could not count a license refusal for ${error.organizationId}: ${failure instanceof Error ? failure.message : String(failure)}`,
            );
          }),
        ).pipe(concatMap(() => throwError(() => error)));
      }),
    );
  }
}
