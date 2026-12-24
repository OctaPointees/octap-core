import {
  Injectable,
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  NotFoundException,
} from '@nestjs/common';
import { WEBHOOK_EVENT_TYPES, type WebhookEventType } from '@octap/contracts';
import { recordTestEvent } from '#infra/db/repositories/events.repository.js';
import { withTenant } from '#infra/db/rls.js';
import type { DrizzleDb } from '#infra/db/postgres.provider.js';
import { WebhooksRepository } from '#infra/db/repositories/webhooks.repository.js';
import { generateWebhookSecret } from './webhook-signing.util.js';

/** One test event per endpoint per this many seconds. */
export const TEST_EVENT_INTERVAL_SECONDS = 10;

/** 429 for a test event sent too soon; the controller turns `retryAfterSeconds` into `Retry-After`. */
export class TestEventThrottledException extends HttpException {
  constructor(readonly retryAfterSeconds: number) {
    super(
      {
        statusCode: HttpStatus.TOO_MANY_REQUESTS,
        message: `One test event per endpoint every ${TEST_EVENT_INTERVAL_SECONDS} seconds; try again in ${retryAfterSeconds}s`,
        retryAfterSeconds,
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}

/**
 * Registering and changing an endpoint is the Owner's, from the console (`ConsoleWebhooksService`,
 * which passes its access check's `tx`); an API key with `read` lists them.
 */
@Injectable()
export class WebhookEndpointsService {
  constructor(private readonly repo: WebhooksRepository) {}

  async register(
    organizationId: string,
    url: string,
    description?: string,
    tx?: DrizzleDb,
    eventTypes?: WebhookEventType[] | null,
  ) {
    checkEndpointUrl(url);
    const secret = generateWebhookSecret();
    const endpoint = await this.repo.createEndpoint(
      { organizationId, url, secret, description, eventTypes: checkEventTypes(eventTypes) ?? null },
      tx,
    );
    // The secret is only ever returned here, on registration, and on rotation.
    return { ...withoutSecret(endpoint), secret };
  }

  async list(organizationId: string, tx?: DrizzleDb) {
    const endpoints = await this.repo.listEndpoints(organizationId, tx);
    return endpoints.map(withoutSecret);
  }

  /** Which events it receives (`null`: every type) and its description; a field left out stays (OCT-429). */
  async update(
    organizationId: string,
    endpointId: string,
    changes: { eventTypes?: unknown; description?: unknown },
    tx?: DrizzleDb,
  ) {
    if (changes.description !== undefined && changes.description !== null && typeof changes.description !== 'string')
      throw new BadRequestException('description must be a string or null');
    const updated = await this.repo.updateEndpoint(
      organizationId,
      endpointId,
      {
        ...(changes.eventTypes !== undefined ? { eventTypes: checkEventTypes(changes.eventTypes) } : {}),
        ...(changes.description !== undefined ? { description: changes.description as string | null } : {}),
      },
      tx,
    );
    if (!updated) throw new NotFoundException(`Webhook endpoint ${endpointId} was not found for this organization`);
    return withoutSecret(updated);
  }

  /** Where its events go from now on, checked like a new endpoint's; its secret stays. */
  async changeUrl(organizationId: string, endpointId: string, url: unknown, tx?: DrizzleDb) {
    if (typeof url !== 'string') throw new BadRequestException('url is required');
    checkEndpointUrl(url);
    const updated = await this.repo.changeEndpointUrl(organizationId, endpointId, url, tx);
    if (!updated) throw new NotFoundException(`Webhook endpoint ${endpointId} was not found for this organization`);
    return withoutSecret(updated);
  }

  /** Deletes it, its deliveries with it. */
  async remove(organizationId: string, endpointId: string, tx?: DrizzleDb) {
    if (!(await this.repo.deleteEndpoint(organizationId, endpointId, tx)))
      throw new NotFoundException(`Webhook endpoint ${endpointId} was not found for this organization`);
    return { id: endpointId, deleted: true as const };
  }

  async disable(organizationId: string, endpointId: string, tx?: DrizzleDb) {
    await this.assertOwned(organizationId, endpointId, tx);
    return withoutSecret(await this.repo.setEndpointStatus(organizationId, endpointId, 'DISABLED', tx));
  }

  async enable(organizationId: string, endpointId: string, tx?: DrizzleDb) {
    await this.assertOwned(organizationId, endpointId, tx);
    return withoutSecret(await this.repo.setEndpointStatus(organizationId, endpointId, 'ACTIVE', tx));
  }

  async rotateSecret(organizationId: string, endpointId: string, tx?: DrizzleDb) {
    await this.assertOwned(organizationId, endpointId, tx);
    const secret = generateWebhookSecret();
    const endpoint = await this.repo.rotateEndpointSecret(organizationId, endpointId, secret, tx);
    return { ...withoutSecret(endpoint), secret };
  }

  /**
   * Queues a `webhook.test` event to this endpoint only, so the Owner can check it receives and
   * verifies deliveries before anything real happens. A DISABLED endpoint gets nothing: 409.
   */
  /**
   * Queues one `webhook.test` delivery carrying `message`, tried once (see the processor). At most
   * one per endpoint every `TEST_EVENT_INTERVAL_SECONDS`, else 429.
   */
  async sendTest(organizationId: string, endpointId: string, message: string, tx: DrizzleDb) {
    const endpoint = await this.assertOwned(organizationId, endpointId, tx);
    if (endpoint.status !== 'ACTIVE') {
      throw new ConflictException('Enable this endpoint before sending it a test event');
    }
    const since = await this.repo.secondsSinceLastTest(organizationId, endpointId, tx);
    if (since !== null && since < TEST_EVENT_INTERVAL_SECONDS) {
      throw new TestEventThrottledException(Math.max(1, Math.ceil(TEST_EVENT_INTERVAL_SECONDS - since)));
    }
    const queued = await withTenant(tx, organizationId, (db) =>
      recordTestEvent(db, { organizationId, endpointId, message }),
    );
    return { ...queued, endpointId, eventType: 'webhook.test' as const, status: 'PENDING' as const };
  }

  private async assertOwned(organizationId: string, endpointId: string, tx?: DrizzleDb) {
    const existing = await this.repo.findEndpointForOrganization(organizationId, endpointId, tx);
    if (!existing) {
      throw new NotFoundException(`Webhook endpoint ${endpointId} was not found for this organization`);
    }
    return existing;
  }
}

type EndpointRow = Awaited<ReturnType<WebhooksRepository['listEndpoints']>>[number];

/** Every response but register and rotate-secret: the stored secret never leaves otherwise. */
function withoutSecret(e: EndpointRow) {
  return {
    id: e.id,
    organizationId: e.organizationId,
    url: e.url,
    description: e.description,
    status: e.status,
    eventTypes: e.eventTypes,
    disabledReason: e.disabledReason as 'FAILING' | null,
    failingSince: e.failingSince,
    previousSecretExpiresAt:
      e.previousSecretExpiresAt && e.previousSecretExpiresAt > new Date() ? e.previousSecretExpiresAt : null,
    createdAt: e.createdAt,
    updatedAt: e.updatedAt,
  };
}

/** An http(s) URL with a host, as `new URL` reads it; anything else is a 400. */
export function checkEndpointUrl(url: string) {
  let parsed: URL | undefined;
  try {
    parsed = /^https?:\/\//i.test(url) ? new URL(url) : undefined;
  } catch {
    parsed = undefined;
  }
  if (!parsed?.hostname) throw new BadRequestException('A valid http(s) URL is required');
}

/**
 * A subscription as stored: `null` for every type, or the named types once each, in the order of
 * `WEBHOOK_EVENT_TYPES`. Undefined stays undefined. An empty list would receive nothing: refused.
 */
export function checkEventTypes(value: unknown): WebhookEventType[] | null | undefined {
  if (value === undefined || value === null) return value;
  if (!Array.isArray(value) || value.length === 0)
    throw new BadRequestException('eventTypes must be a non-empty list of event types, or null for every type');
  const known = new Set<string>(WEBHOOK_EVENT_TYPES);
  const unknown = value.filter((type) => typeof type !== 'string' || !known.has(type));
  if (unknown.length > 0) throw new BadRequestException(`Unknown event types: ${unknown.map(String).join(', ')}`);
  return WEBHOOK_EVENT_TYPES.filter((type) => value.includes(type));
}
