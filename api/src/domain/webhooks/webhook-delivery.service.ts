import { Injectable, BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import type { DrizzleDb } from '#infra/db/postgres.provider.js';
import { WEBHOOK_BULK_REPLAY_LIMIT } from '@octap/contracts';
import { WebhooksRepository, type DeliveryFilter } from '#infra/db/repositories/webhooks.repository.js';

@Injectable()
export class WebhookDeliveryService {
  constructor(private readonly repo: WebhooksRepository) {}

  async list(organizationId: string, filter: DeliveryFilter = {}, tx?: DrizzleDb) {
    return this.repo.listDeliveries(organizationId, filter, tx);
  }

  /** Re-queues a DEAD_LETTER delivery for immediate redelivery, same event id. */
  async replay(organizationId: string, deliveryId: string, tx?: DrizzleDb) {
    const delivery = await this.repo.findDeliveryForOrganization(organizationId, deliveryId, tx);
    if (!delivery) {
      throw new NotFoundException(`Delivery ${deliveryId} was not found for this organization`);
    }
    if (delivery.eventType === 'webhook.test') {
      throw new BadRequestException('A test event is tried once; send a new one from its endpoint instead');
    }
    if (delivery.status !== 'DEAD_LETTER') {
      throw new BadRequestException(`Only a DEAD_LETTER delivery can be replayed (current status: ${delivery.status})`);
    }
    return this.repo.resetForReplay(organizationId, deliveryId, tx);
  }

  /**
   * Queues again every DEAD_LETTER delivery of one endpoint since `since`, up to
   * `WEBHOOK_BULK_REPLAY_LIMIT` at a time (OCT-429). The endpoint must be on, or they would dead-letter again.
   */
  async replayAll(organizationId: string, endpointId: string, since: unknown, tx?: DrizzleDb) {
    const from = typeof since === 'string' ? new Date(since) : undefined;
    if (!from || Number.isNaN(from.getTime())) throw new BadRequestException('since must be an ISO 8601 time');
    const endpoint = await this.repo.findEndpointForOrganization(organizationId, endpointId, tx);
    if (!endpoint) throw new NotFoundException(`Webhook endpoint ${endpointId} was not found for this organization`);
    if (endpoint.status !== 'ACTIVE')
      throw new ConflictException('Turn this endpoint back on before replaying its deliveries');
    return this.repo.replayDeadLetters(organizationId, endpointId, from, WEBHOOK_BULK_REPLAY_LIMIT, tx);
  }

  /** A delivery's HTTP attempts, newest first (OCT-429). */
  async attempts(organizationId: string, deliveryId: string, tx?: DrizzleDb) {
    const attempts = await this.repo.listAttempts(organizationId, deliveryId, tx);
    if (!attempts) throw new NotFoundException(`Delivery ${deliveryId} was not found for this organization`);
    return attempts.map((attempt) => ({
      id: attempt.id,
      deliveryId: attempt.deliveryId,
      attemptNumber: attempt.attemptNumber,
      attemptedAt: attempt.attemptedAt,
      responseStatus: attempt.responseStatus,
      durationMs: attempt.durationMs,
      responseBody: attempt.responseBody,
      error: attempt.error,
    }));
  }
}
