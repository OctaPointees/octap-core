import { Injectable, Logger } from '@nestjs/common';
import {
  WEBHOOK_API_VERSION,
  WEBHOOK_ATTEMPT_BODY_LIMIT,
  WEBHOOK_LEGACY_SIGNATURE_HEADER,
  WEBHOOK_SIGNATURE_HEADER,
} from '@octap/contracts';
import { WebhooksRepository, type WebhookDeliveryWithEvent } from '#infra/db/repositories/webhooks.repository.js';
import { signWebhookPayload, timestampedSignatureHeader } from './webhook-signing.util.js';

/** Minutes to wait after each failed attempt (1-indexed): about 2.7 days from the first to the last (OCT-429). */
const BACKOFF_MINUTES = [1, 5, 30, 120, 300, 600, 1440, 1440];
/** The first attempt and one after each wait. */
export const MAX_DELIVERY_ATTEMPTS = BACKOFF_MINUTES.length + 1;
const REQUEST_TIMEOUT_MS = 10_000;

function backoffFor(attemptCount: number): Date {
  const minutes = BACKOFF_MINUTES[Math.min(attemptCount - 1, BACKOFF_MINUTES.length - 1)];
  return new Date(Date.now() + minutes * 60_000);
}

/** The start of a response's body, at most `WEBHOOK_ATTEMPT_BODY_LIMIT` characters, without reading the rest. */
async function bodyStart(response: Response): Promise<string | null> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  try {
    while (text.length < WEBHOOK_ATTEMPT_BODY_LIMIT) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    // A body that breaks off is kept as far as it came.
  } finally {
    void reader.cancel().catch(() => undefined);
  }
  return text.length > 0 ? text.slice(0, WEBHOOK_ATTEMPT_BODY_LIMIT) : null;
}

/**
 * Carries one claimed delivery through signing, the HTTP attempt, and the retry/dead-letter decision.
 * A `webhook.test` delivery is never retried: it dead-letters on its first failure, and its failures
 * don't count toward turning the endpoint off.
 *
 * Every attempt is kept (OCT-429), and a failure counts against the endpoint: one failing with no
 * success for `WEBHOOK_AUTO_DISABLE_AFTER_HOURS` is turned off, and its Owner and Business Developers told.
 */
@Injectable()
export class WebhookDeliveryProcessor {
  private readonly logger = new Logger(WebhookDeliveryProcessor.name);

  constructor(private readonly repo: WebhooksRepository) {}

  async process(delivery: WebhookDeliveryWithEvent, now = new Date()): Promise<void> {
    const endpoint = await this.repo.findEndpointById(delivery.endpointId);
    if (!endpoint || endpoint.status !== 'ACTIVE') {
      // Kept as DEAD_LETTER, so it can be replayed once the endpoint is back on.
      await this.repo.markDeadLetter(delivery.id, null, 'Endpoint is disabled or no longer exists');
      return;
    }

    // The event's id, not the delivery's: the same for every endpoint, retry and replay.
    const body = JSON.stringify({
      id: delivery.eventId,
      type: delivery.eventType,
      data: delivery.payload,
      occurredAt: delivery.occurredAt.toISOString(),
      sequence: delivery.eventSequence,
      organizationId: delivery.organizationId,
      apiVersion: WEBHOOK_API_VERSION,
    });
    const timestamp = Math.floor(now.getTime() / 1000);
    const secrets = [endpoint.secret];
    if (endpoint.previousSecret && endpoint.previousSecretExpiresAt && endpoint.previousSecretExpiresAt > now)
      secrets.push(endpoint.previousSecret);

    const started = Date.now();
    let responseStatus: number | null = null;
    let responseBody: string | null = null;
    let error: string | null = null;
    try {
      const response = await fetch(endpoint.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-octap-event-id': delivery.eventId,
          'x-octap-event-type': delivery.eventType,
          'x-octap-timestamp': String(timestamp),
          [WEBHOOK_SIGNATURE_HEADER]: timestampedSignatureHeader(body, timestamp, secrets),
          // The body alone, current secret only: for receivers that haven't moved to the header above.
          [WEBHOOK_LEGACY_SIGNATURE_HEADER]: signWebhookPayload(body, endpoint.secret),
        },
        body,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      responseStatus = response.status;
      responseBody = await bodyStart(response);
      if (!response.ok) error = `HTTP ${response.status}`;
    } catch (err: unknown) {
      error = err instanceof Error ? err.message : String(err);
    }

    await this.repo.recordAttempt(delivery.id, {
      attemptNumber: delivery.attemptCount,
      attemptedAt: now,
      responseStatus,
      durationMs: Date.now() - started,
      responseBody,
      error,
    });
    if (error === null) {
      await this.repo.markDelivered(delivery.id, responseStatus!);
      return;
    }
    await this.handleFailure(delivery, responseStatus, error, now);
  }

  private async handleFailure(
    delivery: WebhookDeliveryWithEvent,
    responseStatus: number | null,
    error: string,
    now: Date,
  ): Promise<void> {
    // A test event is tried once: the sender sees the result and sends another to try again.
    if (delivery.eventType === 'webhook.test') {
      await this.repo.markDeadLetter(delivery.id, responseStatus, error);
      return;
    }
    if (await this.repo.recordEndpointFailure(delivery.endpointId, error, now))
      this.logger.warn(`endpoint ${delivery.endpointId} turned off: its deliveries kept failing`);
    if (delivery.attemptCount >= MAX_DELIVERY_ATTEMPTS) {
      this.logger.error(`delivery ${delivery.id} exhausted retries, dead-lettering: ${error}`);
      await this.repo.markDeadLetter(delivery.id, responseStatus, error);
      return;
    }
    this.logger.warn(`delivery ${delivery.id} attempt ${delivery.attemptCount} failed: ${error}`);
    await this.repo.scheduleRetry(delivery.id, backoffFor(delivery.attemptCount), responseStatus, error);
  }
}
