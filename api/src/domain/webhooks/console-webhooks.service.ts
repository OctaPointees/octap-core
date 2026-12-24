import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import type { SendWebhookTestEventRequest } from '@octap/contracts';

/** What the console sends; `eventTypes` is checked against `WEBHOOK_EVENT_TYPES` here. */
type RegisterInput = { url: string; description?: string; eventTypes?: unknown };
type UpdateInput = { eventTypes?: unknown; description?: unknown };
import type { DrizzleDb } from '#infra/db/postgres.provider.js';
import { ConsoleAccessError } from '#infra/db/repositories/console-access.js';
import { ConsoleOrganizationsRepository } from '#infra/db/repositories/console-organizations.repository.js';
import { checkEventTypes, WebhookEndpointsService } from './webhook-endpoints.service.js';
import type { DeliveryFilter } from '#infra/db/repositories/webhooks.repository.js';
import { WEBHOOK_EVENT_TYPES } from '@octap/contracts';

const DELIVERY_QUERY = new Set(['endpointId', 'eventType', 'status', 'limit']);
const DELIVERY_STATUSES = ['PENDING', 'DELIVERED', 'DEAD_LETTER'] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The most deliveries one page shows; 50 when `limit` is left out. */
export const DELIVERY_LIST_MAX = 200;

/** The console's deliveries query, checked: anything Core can't narrow by is refused, not ignored. */
export function readDeliveryQuery(query: Record<string, unknown>): DeliveryFilter {
  const unknown = Object.keys(query).filter((key) => !DELIVERY_QUERY.has(key));
  if (unknown.length) throw new BadRequestException(`Unknown query parameter: ${unknown.join(', ')}`);
  const { endpointId, eventType, status, limit } = query;
  const filter: DeliveryFilter = {};
  if (endpointId !== undefined) {
    if (typeof endpointId !== 'string' || !UUID.test(endpointId))
      throw new BadRequestException('endpointId must be an endpoint id');
    filter.endpointId = endpointId;
  }
  if (eventType !== undefined) {
    if (typeof eventType !== 'string' || !(WEBHOOK_EVENT_TYPES as readonly string[]).includes(eventType))
      throw new BadRequestException(`eventType must be one of: ${WEBHOOK_EVENT_TYPES.join(', ')}`);
    filter.eventType = eventType;
  }
  if (status !== undefined) {
    const upper = typeof status === 'string' ? status.toUpperCase() : '';
    if (!(DELIVERY_STATUSES as readonly string[]).includes(upper))
      throw new BadRequestException(`status must be one of: ${DELIVERY_STATUSES.join(', ')}`);
    filter.status = upper as DeliveryFilter['status'];
  }
  if (limit !== undefined) {
    const n = typeof limit === 'string' && /^\d+$/.test(limit) ? Number(limit) : NaN;
    if (!(n >= 1 && n <= DELIVERY_LIST_MAX))
      throw new BadRequestException(`limit must be a whole number from 1 to ${DELIVERY_LIST_MAX}`);
    filter.limit = n;
  }
  return filter;
}
import { WebhookDeliveryService } from './webhook-delivery.service.js';

/**
 * The organization's webhook endpoints and deliveries from the console session.
 *
 * - Owner or Business Developer: list endpoints and deliveries, send a test event, replay a
 *   dead-lettered delivery. That is what building and debugging an integration takes, and none of it
 *   changes where events go or how they are signed: a replay resends an event already recorded.
 * - Owner only: register, change the URL, delete, disable, enable and rotate a secret. Registering chooses where the
 *   organization's events are sent and returns the signing secret; the others can break a live
 *   integration at once. This is the same line as for API keys, where only the Owner manages a live
 *   `write` key.
 *
 * Every call runs inside its access check's transaction, holding the organization and membership
 * rows FOR SHARE, so a write commits only while the caller still has that access. Endpoint and
 * delivery rules are `WebhookEndpointsService`'s and `WebhookDeliveryService`'s.
 */
@Injectable()
export class ConsoleWebhooksService {
  constructor(
    private readonly organizations: ConsoleOrganizationsRepository,
    private readonly endpoints: WebhookEndpointsService,
    private readonly deliveries: WebhookDeliveryService,
  ) {}

  private async owner<T>(userId: string, orgId: string, action: (tx: DrizzleDb) => Promise<T>): Promise<T> {
    try {
      return await this.organizations.withOwnerAccess(userId, orgId, action);
    } catch (error) {
      if (error instanceof ConsoleAccessError) throw new ForbiddenException(OWNER_ONLY);
      throw error;
    }
  }

  /** Owner or Business Developer. */
  private async developer<T>(userId: string, orgId: string, action: (tx: DrizzleDb) => Promise<T>): Promise<T> {
    try {
      return await this.organizations.withEditorAccess(userId, orgId, action);
    } catch (error) {
      if (error instanceof ConsoleAccessError) throw new ForbiddenException(DENIED);
      throw error;
    }
  }

  listEndpoints(userId: string, orgId: string) {
    return this.developer(userId, orgId, (tx) => this.endpoints.list(orgId, tx));
  }

  /** The response is the only time the signing secret is shown. */
  registerEndpoint(userId: string, orgId: string, input: RegisterInput) {
    if (!input || typeof input !== 'object' || Array.isArray(input))
      throw new BadRequestException('Webhook endpoint body must be an object');
    if (typeof input.url !== 'string') throw new BadRequestException('url is required');
    if (input.description !== undefined && typeof input.description !== 'string')
      throw new BadRequestException('description must be a string');
    return this.owner(userId, orgId, (tx) =>
      this.endpoints.register(orgId, input.url, input.description, tx, checkEventTypes(input.eventTypes)),
    );
  }

  /** Which events it receives and its description (OCT-429). Owner only: it changes where events go. */
  updateEndpoint(userId: string, orgId: string, endpointId: string, input: UpdateInput) {
    if (!input || typeof input !== 'object' || Array.isArray(input))
      throw new BadRequestException('Webhook endpoint body must be an object');
    const extra = Object.keys(input).filter((key) => key !== 'eventTypes' && key !== 'description');
    if (extra.length > 0) throw new BadRequestException(`Unsupported fields: ${extra.join(', ')}`);
    return this.owner(userId, orgId, (tx) => this.endpoints.update(orgId, endpointId, input, tx));
  }

  /** Where its events go. Owner only, like registering: it chooses where the events are sent. */
  changeEndpointUrl(userId: string, orgId: string, endpointId: string, input: { url?: unknown }) {
    if (!input || typeof input !== 'object' || Array.isArray(input))
      throw new BadRequestException('Webhook endpoint body must be an object');
    const extra = Object.keys(input).filter((key) => key !== 'url');
    if (extra.length > 0) throw new BadRequestException(`Unsupported fields: ${extra.join(', ')}`);
    if (typeof input.url !== 'string') throw new BadRequestException('url is required');
    return this.owner(userId, orgId, (tx) => this.endpoints.changeUrl(orgId, endpointId, input.url, tx));
  }

  /** Deletes it with its deliveries. Owner only. */
  deleteEndpoint(userId: string, orgId: string, endpointId: string) {
    return this.owner(userId, orgId, (tx) => this.endpoints.remove(orgId, endpointId, tx));
  }

  disableEndpoint(userId: string, orgId: string, endpointId: string) {
    return this.owner(userId, orgId, (tx) => this.endpoints.disable(orgId, endpointId, tx));
  }

  enableEndpoint(userId: string, orgId: string, endpointId: string) {
    return this.owner(userId, orgId, (tx) => this.endpoints.enable(orgId, endpointId, tx));
  }

  /** The response is the only time the new secret is shown; the old one stops verifying at once. */
  rotateSecret(userId: string, orgId: string, endpointId: string) {
    return this.owner(userId, orgId, (tx) => this.endpoints.rotateSecret(orgId, endpointId, tx));
  }

  /**
   * Queues a signed `webhook.test` delivery carrying the caller's message, to this endpoint only
   * (OCT-297). Tried once; at most one per endpoint every 10 seconds.
   */
  sendTestEvent(userId: string, orgId: string, endpointId: string, input: SendWebhookTestEventRequest) {
    if (!input || typeof input !== 'object' || Array.isArray(input) || typeof input.message !== 'string')
      throw new BadRequestException('message is required');
    const message = input.message.trim();
    if (message.length < 1 || message.length > TEST_MESSAGE_MAX_LENGTH)
      throw new BadRequestException(`message must be 1–${TEST_MESSAGE_MAX_LENGTH} characters`);
    return this.developer(userId, orgId, (tx) => this.endpoints.sendTest(orgId, endpointId, message, tx));
  }

  /**
   * The deliveries, optionally narrowed by `?endpointId=`, `?eventType=`, `?status=` and `?limit=` (D-14).
   * Access first: a non-member is refused whatever the query says.
   */
  listDeliveries(userId: string, orgId: string, query: Record<string, unknown> = {}) {
    return this.developer(userId, orgId, (tx) => this.deliveries.list(orgId, readDeliveryQuery(query), tx));
  }

  /** Re-queues an endpoint's DEAD_LETTER deliveries since a time (OCT-429): like replaying each one. */
  replayDeliveries(userId: string, orgId: string, endpointId: string, input: { since?: unknown }) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new BadRequestException('since is required');
    return this.developer(userId, orgId, (tx) => this.deliveries.replayAll(orgId, endpointId, input.since, tx));
  }

  /** A delivery's HTTP attempts, newest first (OCT-429). */
  listAttempts(userId: string, orgId: string, deliveryId: string) {
    return this.developer(userId, orgId, (tx) => this.deliveries.attempts(orgId, deliveryId, tx));
  }

  /** Re-queues a DEAD_LETTER delivery, same event id and payload. */
  replayDelivery(userId: string, orgId: string, deliveryId: string) {
    return this.developer(userId, orgId, (tx) => this.deliveries.replay(orgId, deliveryId, tx));
  }
}

const TEST_MESSAGE_MAX_LENGTH = 500;
const DENIED =
  'Only an active Owner or Business Developer of an active organization can see, test or replay its webhooks';
const OWNER_ONLY = 'Only an active Owner of an active organization can register or change its webhook endpoints';
