import { Inject, Injectable } from '@nestjs/common';
import { and, asc, desc, eq, gte, inArray, lte, ne, sql } from 'drizzle-orm';
import { WEBHOOK_AUTO_DISABLE_AFTER_HOURS, WEBHOOK_SECRET_GRACE_HOURS, type WebhookEventType } from '@octap/contracts';
import { SYSTEM_ACTOR } from '#observability/request-context.js';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { organizationEvents } from '../schema/events.schema.js';
import { webhookDeliveryAttempts, webhookEndpoints, webhookDeliveries } from '../schema/webhooks.schema.js';
import { withTenant } from '../rls.js';
import { recordAudit } from './audit.repository.js';
import { recordInternalEvent } from './events.repository.js';
import { inTenantOf, tenantOf } from './tenant-lookup.js';

const HOUR_MS = 3600_000;
/**
 * A failure this long after the previous one starts `failingSince` over. Twice the longest retry
 * gap (24 h), so an endpoint that keeps failing is never reset between its retries.
 */
const FAILURE_RESET_HOURS = 48;

/** One HTTP attempt, as the delivery processor saw it. */
export interface DeliveryAttempt {
  attemptNumber: number;
  attemptedAt: Date;
  responseStatus: number | null;
  durationMs: number;
  responseBody: string | null;
  error: string | null;
}

/**
 * How long a claimed delivery stays invisible to other pollers. Comfortably above the delivery
 * HTTP timeout, so it only lapses if the claiming worker died mid-attempt — then it's retried.
 */
export const DELIVERY_CLAIM_LEASE_MS = 60_000;

/** A delivery with the event it carries, the shape every delivery read returns. */
export interface WebhookDeliveryWithEvent {
  /** This delivery, to replay it. */
  id: string;
  organizationId: string;
  endpointId: string;
  /** The event delivered: the body's `id` and `x-octap-event-id`, the same for every endpoint. */
  eventId: string;
  eventType: string;
  payload: unknown;
  /** The event's place in the organization's log, and when it happened. */
  eventSequence: number;
  occurredAt: Date;
  status: 'PENDING' | 'DELIVERED' | 'DEAD_LETTER';
  attemptCount: number;
  nextAttemptAt: Date;
  lastResponseStatus: number | null;
  lastError: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/** What the deliveries' reads join: the event's type and payload. */
/** What the deliveries list can be narrowed to (D-14). */
export interface DeliveryFilter {
  endpointId?: string;
  eventType?: string;
  status?: (typeof webhookDeliveries.$inferSelect)['status'];
  limit?: number;
}

const WITH_EVENT = {
  event: { columns: { type: true, payload: true, sequence: true, createdAt: true } },
} as const;

function flatten(
  row: typeof webhookDeliveries.$inferSelect & {
    event: { type: string; payload: unknown; sequence: number; createdAt: Date };
  },
): WebhookDeliveryWithEvent {
  const { event, ...delivery } = row;
  return {
    ...delivery,
    eventType: event.type,
    payload: event.payload,
    eventSequence: Number(event.sequence),
    occurredAt: event.createdAt,
  };
}

/** Reads delivery `id` with its event, under the caller's tenant context. */
async function deliveryWithEvent(tx: DrizzleDb, id: string): Promise<WebhookDeliveryWithEvent | undefined> {
  const row = await tx.query.webhookDeliveries.findFirst({ where: eq(webhookDeliveries.id, id), with: WITH_EVENT });
  return row && flatten(row);
}

/**
 * Request-path methods take an optional `db`, so a console route can run them inside its Owner
 * check's transaction (`ConsoleWebhooksService`).
 *
 * Every method runs under an organization's RLS context (`withTenant`), except the worker's scan for
 * due deliveries across organizations (`claimDueDeliveries`). Request paths pass the authenticated
 * organization, so RLS refuses another organization's endpoint or delivery. Only the delivery
 * worker's callbacks (`findEndpointById`, `markDelivered`, `scheduleRetry`, `markDeadLetter`) start
 * from an id and run under that row's own organization.
 */
@Injectable()
export class WebhooksRepository {
  constructor(@Inject(DRIZZLE_DB) private readonly db: DrizzleDb) {}

  /** Runs `work` under the organization that owns endpoint `id`. */
  private ofEndpoint<T>(id: string, work: (tx: DrizzleDb) => Promise<T>) {
    return inTenantOf(this.db, (db) => tenantOf.webhookEndpoint(db, id), work);
  }

  /** Runs `work` under the organization that owns delivery `id`. */
  private ofDelivery<T>(id: string, work: (tx: DrizzleDb) => Promise<T>) {
    return inTenantOf(this.db, (db) => tenantOf.webhookDelivery(db, id), work);
  }

  // --- Endpoints -----------------------------------------------------------

  async createEndpoint(
    params: {
      organizationId: string;
      url: string;
      secret: string;
      description?: string;
      eventTypes?: WebhookEventType[] | null;
    },
    db: DrizzleDb = this.db,
  ) {
    return withTenant(db, params.organizationId, async (tx) => {
      const [created] = await tx.insert(webhookEndpoints).values(params).returning();
      await recordAudit(tx, {
        organizationId: params.organizationId,
        action: 'webhook_endpoint.registered',
        targetType: 'webhook_endpoint',
        targetId: created.id,
        // Only the origin: a webhook path often carries a token, and this row can never be purged.
        changes: {
          origin: new URL(created.url).origin,
          ...(created.eventTypes ? { eventTypes: created.eventTypes } : {}),
        },
      });
      return created;
    });
  }

  /** Changes which events it receives and its description (OCT-429). Undefined: not found. */
  async updateEndpoint(
    organizationId: string,
    endpointId: string,
    changes: { eventTypes?: WebhookEventType[] | null; description?: string | null },
    db: DrizzleDb = this.db,
  ) {
    return withTenant(db, organizationId, async (tx) => {
      const [before] = await tx
        .select()
        .from(webhookEndpoints)
        .where(and(eq(webhookEndpoints.id, endpointId), eq(webhookEndpoints.organizationId, organizationId)))
        .for('update');
      if (!before) return undefined;
      const [updated] = await tx
        .update(webhookEndpoints)
        .set({ ...changes, updatedAt: new Date() })
        .where(eq(webhookEndpoints.id, endpointId))
        .returning();
      const changed: Record<string, unknown> = {};
      if (changes.eventTypes !== undefined && JSON.stringify(before.eventTypes) !== JSON.stringify(updated.eventTypes))
        changed.eventTypes = { from: before.eventTypes, to: updated.eventTypes };
      if (changes.description !== undefined && before.description !== updated.description) changed.description = true;
      if (Object.keys(changed).length > 0)
        await recordAudit(tx, {
          organizationId,
          action: 'webhook_endpoint.updated',
          targetType: 'webhook_endpoint',
          targetId: endpointId,
          changes: changed,
        });
      return updated;
    });
  }

  /**
   * Sends its events to another URL from now on: deliveries still pending go there on their next try.
   * A new receiver starts with no failing streak; an endpoint OctaP turned off stays off until the
   * Owner turns it on. Undefined: not found.
   */
  async changeEndpointUrl(organizationId: string, endpointId: string, url: string, db: DrizzleDb = this.db) {
    return withTenant(db, organizationId, async (tx) => {
      const [before] = await tx
        .select()
        .from(webhookEndpoints)
        .where(and(eq(webhookEndpoints.id, endpointId), eq(webhookEndpoints.organizationId, organizationId)))
        .for('update');
      if (!before) return undefined;
      if (before.url === url) return before;
      const [updated] = await tx
        .update(webhookEndpoints)
        .set({ url, failingSince: null, lastFailureAt: null, updatedAt: new Date() })
        .where(eq(webhookEndpoints.id, endpointId))
        .returning();
      await recordAudit(tx, {
        organizationId,
        action: 'webhook_endpoint.url_changed',
        targetType: 'webhook_endpoint',
        targetId: endpointId,
        // Only the origins: a webhook path often carries a token, and this row can never be purged.
        changes: { origin: { from: new URL(before.url).origin, to: new URL(updated.url).origin } },
      });
      return updated;
    });
  }

  /**
   * Deletes the endpoint with its deliveries and their attempts: nothing more is sent to it. The
   * events stay, for the other endpoints and `GET /v1/events`. False: not found.
   */
  async deleteEndpoint(organizationId: string, endpointId: string, db: DrizzleDb = this.db) {
    return withTenant(db, organizationId, async (tx) => {
      const [deleted] = await tx
        .delete(webhookEndpoints)
        .where(and(eq(webhookEndpoints.id, endpointId), eq(webhookEndpoints.organizationId, organizationId)))
        .returning();
      if (!deleted) return false;
      await recordAudit(tx, {
        organizationId,
        action: 'webhook_endpoint.deleted',
        targetType: 'webhook_endpoint',
        targetId: endpointId,
        changes: { origin: new URL(deleted.url).origin },
      });
      return true;
    });
  }

  async listEndpoints(organizationId: string, db: DrizzleDb = this.db) {
    return withTenant(db, organizationId, (tx) =>
      tx.query.webhookEndpoints.findMany({
        where: eq(webhookEndpoints.organizationId, organizationId),
        orderBy: [desc(webhookEndpoints.createdAt)],
      }),
    );
  }

  async findEndpointForOrganization(organizationId: string, endpointId: string, db: DrizzleDb = this.db) {
    return withTenant(db, organizationId, (tx) =>
      tx.query.webhookEndpoints.findFirst({
        where: and(eq(webhookEndpoints.id, endpointId), eq(webhookEndpoints.organizationId, organizationId)),
      }),
    );
  }

  /**
   * Seconds since this endpoint's last test event was queued, `null` before its first. Locks the
   * endpoint row FOR UPDATE first, so two test requests for one endpoint take turns and the second
   * sees the first: the caller keeps the lock until its transaction commits.
   */
  async secondsSinceLastTest(organizationId: string, endpointId: string, db: DrizzleDb): Promise<number | null> {
    return withTenant(db, organizationId, async (tx) => {
      await tx
        .select({ id: webhookEndpoints.id })
        .from(webhookEndpoints)
        .where(and(eq(webhookEndpoints.id, endpointId), eq(webhookEndpoints.organizationId, organizationId)))
        .for('update');
      const [row] = await tx
        .select({
          seconds: sql<number | null>`extract(epoch from now() - max(${webhookDeliveries.createdAt}))::float8`,
        })
        .from(webhookDeliveries)
        .innerJoin(organizationEvents, eq(organizationEvents.id, webhookDeliveries.eventId))
        .where(and(eq(webhookDeliveries.endpointId, endpointId), eq(organizationEvents.type, 'webhook.test')));
      return row?.seconds ?? null;
    });
  }

  async findEndpointById(endpointId: string) {
    return this.ofEndpoint(endpointId, (tx) =>
      tx.query.webhookEndpoints.findFirst({ where: eq(webhookEndpoints.id, endpointId) }),
    );
  }

  async setEndpointStatus(
    organizationId: string,
    endpointId: string,
    status: 'ACTIVE' | 'DISABLED',
    db: DrizzleDb = this.db,
  ) {
    return withTenant(db, organizationId, async (tx) => {
      const [before] = await tx
        .select({ status: webhookEndpoints.status })
        .from(webhookEndpoints)
        .where(eq(webhookEndpoints.id, endpointId))
        .for('update');
      // A person's choice either way: turning it on starts its failures afresh.
      const [updated] = await tx
        .update(webhookEndpoints)
        .set({ status, disabledReason: null, failingSince: null, updatedAt: new Date() })
        .where(eq(webhookEndpoints.id, endpointId))
        .returning();
      if (before && before.status !== status)
        await recordAudit(tx, {
          organizationId,
          action: status === 'ACTIVE' ? 'webhook_endpoint.enabled' : 'webhook_endpoint.disabled',
          targetType: 'webhook_endpoint',
          targetId: endpointId,
        });
      return updated;
    });
  }

  /**
   * The new secret signs from now on. The one it replaces keeps signing next to it for
   * `WEBHOOK_SECRET_GRACE_HOURS` (OCT-429), so deliveries already on their way still verify while the
   * receiver switches; a second rotation inside that window drops the oldest.
   */
  async rotateEndpointSecret(organizationId: string, endpointId: string, secret: string, db: DrizzleDb = this.db) {
    return withTenant(db, organizationId, async (tx) => {
      const now = new Date();
      const [updated] = await tx
        .update(webhookEndpoints)
        .set({
          secret,
          previousSecret: sql`${webhookEndpoints.secret}`,
          previousSecretExpiresAt: new Date(now.getTime() + WEBHOOK_SECRET_GRACE_HOURS * HOUR_MS),
          updatedAt: now,
        })
        .where(eq(webhookEndpoints.id, endpointId))
        .returning();
      await recordAudit(tx, {
        organizationId,
        action: 'webhook_endpoint.secret_rotated',
        targetType: 'webhook_endpoint',
        targetId: endpointId,
      });
      return updated;
    });
  }

  // --- Deliveries ------------------------------------------------------------

  /**
   * The organization's deliveries, newest first (ties by id, so a page is stable), optionally only
   * one endpoint's, one event type's or one status's (D-14).
   */
  async listDeliveries(organizationId: string, filter: DeliveryFilter = {}, db: DrizzleDb = this.db) {
    return withTenant(db, organizationId, (tx) =>
      tx.query.webhookDeliveries
        .findMany({
          where: and(
            eq(webhookDeliveries.organizationId, organizationId),
            filter.endpointId ? eq(webhookDeliveries.endpointId, filter.endpointId) : undefined,
            filter.status ? eq(webhookDeliveries.status, filter.status) : undefined,
            filter.eventType
              ? inArray(
                  webhookDeliveries.eventId,
                  tx
                    .select({ id: organizationEvents.id })
                    .from(organizationEvents)
                    .where(
                      and(
                        eq(organizationEvents.organizationId, organizationId),
                        eq(organizationEvents.type, filter.eventType),
                      ),
                    ),
                )
              : undefined,
          ),
          orderBy: [desc(webhookDeliveries.createdAt), desc(webhookDeliveries.id)],
          limit: filter.limit ?? 50,
          with: WITH_EVENT,
        })
        .then((rows) => rows.map(flatten)),
    );
  }

  async findDeliveryForOrganization(organizationId: string, deliveryId: string, db: DrizzleDb = this.db) {
    return withTenant(db, organizationId, (tx) =>
      tx.query.webhookDeliveries
        .findFirst({
          where: and(eq(webhookDeliveries.id, deliveryId), eq(webhookDeliveries.organizationId, organizationId)),
          with: WITH_EVENT,
        })
        .then((row) => row && flatten(row)),
    );
  }

  /**
   * Claims up to `limit` PENDING deliveries whose `nextAttemptAt` is due, bumping
   * `attemptCount` with a conditional update so two worker instances racing on the same
   * row only ever have one succeed (same pattern as `OperationsRepository.claimNextPending`
   * on the chain-submit path). A claim leaves the row PENDING, so the condition is on the
   * `attemptCount` that was read, not just the status — otherwise both racers' updates match —
   * and it pushes `nextAttemptAt` out by `DELIVERY_CLAIM_LEASE_MS` so a poll that starts after
   * the claim committed doesn't see the row as due again. The processor's own outcome
   * (`markDelivered`/`scheduleRetry`/`markDeadLetter`) replaces the lease.
   *
   * "Due" is judged on the database clock (`now()`), the same clock that stamped
   * `nextAttemptAt` on enqueue: a JS `Date` is truncated to the millisecond, so a delivery
   * enqueued earlier in that same millisecond would compare as not yet due and be skipped.
   *
   * RLS exception, for the scan only: the worker looks for due deliveries of every organization at
   * once. Each claim then runs under the delivery's own organization.
   */
  async claimDueDeliveries(limit = 10) {
    const candidates = await this.db.query.webhookDeliveries.findMany({
      where: and(eq(webhookDeliveries.status, 'PENDING'), lte(webhookDeliveries.nextAttemptAt, sql`now()`)),
      orderBy: [asc(webhookDeliveries.nextAttemptAt)],
      limit,
    });

    const claimed: WebhookDeliveryWithEvent[] = [];
    for (const candidate of candidates) {
      const row = await withTenant(this.db, candidate.organizationId, async (tx) => {
        const [won] = await tx
          .update(webhookDeliveries)
          .set({
            attemptCount: candidate.attemptCount + 1,
            nextAttemptAt: new Date(Date.now() + DELIVERY_CLAIM_LEASE_MS),
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(webhookDeliveries.id, candidate.id),
              eq(webhookDeliveries.status, 'PENDING'),
              eq(webhookDeliveries.attemptCount, candidate.attemptCount),
            ),
          )
          .returning({ id: webhookDeliveries.id });
        return won && deliveryWithEvent(tx, won.id);
      });
      if (row) {
        claimed.push(row);
      }
    }
    return claimed;
  }

  async markDelivered(id: string, responseStatus: number) {
    await this.ofDelivery(id, async (tx) => {
      const [delivery] = await tx
        .update(webhookDeliveries)
        .set({ status: 'DELIVERED', lastResponseStatus: responseStatus, lastError: null, updatedAt: new Date() })
        .where(eq(webhookDeliveries.id, id))
        .returning({ endpointId: webhookDeliveries.endpointId });
      // The receiver answers again: its failures start afresh.
      if (delivery)
        await tx
          .update(webhookEndpoints)
          .set({ failingSince: null })
          .where(and(eq(webhookEndpoints.id, delivery.endpointId), sql`${webhookEndpoints.failingSince} is not null`));
    });
  }

  /** Keeps one HTTP attempt of delivery `id` (OCT-429). */
  async recordAttempt(id: string, attempt: DeliveryAttempt) {
    await this.ofDelivery(id, async (tx) => {
      const [delivery] = await tx
        .select({ organizationId: webhookDeliveries.organizationId })
        .from(webhookDeliveries)
        .where(eq(webhookDeliveries.id, id));
      if (delivery)
        await tx
          .insert(webhookDeliveryAttempts)
          .values({ organizationId: delivery.organizationId, deliveryId: id, ...attempt });
    });
  }

  /**
   * Counts a failed attempt against its endpoint (OCT-429): remembers when its failures began, and
   * turns it off once they have gone on for `WEBHOOK_AUTO_DISABLE_AFTER_HOURS` with no success in
   * between, telling its Owner and Business Developers. Returns whether it turned it off. Under the
   * endpoint's row lock, so two failing deliveries turn it off once.
   */
  async recordEndpointFailure(endpointId: string, lastError: string, now = new Date()): Promise<boolean> {
    return this.ofEndpoint(endpointId, async (tx) => {
      const [endpoint] = await tx
        .select()
        .from(webhookEndpoints)
        .where(eq(webhookEndpoints.id, endpointId))
        .for('update');
      if (!endpoint || endpoint.status !== 'ACTIVE') return false;
      // A failure long after the last one starts over: the endpoint may have been fixed with nothing
      // sent since, and an old `failingSince` would otherwise turn it off on its first new failure.
      const lastFailure = endpoint.lastFailureAt ?? endpoint.failingSince;
      const stale = !lastFailure || now.getTime() - lastFailure.getTime() > FAILURE_RESET_HOURS * HOUR_MS;
      const failingSince = endpoint.failingSince && !stale ? endpoint.failingSince : now;
      const off = now.getTime() - failingSince.getTime() >= WEBHOOK_AUTO_DISABLE_AFTER_HOURS * HOUR_MS;
      await tx
        .update(webhookEndpoints)
        .set(
          off
            ? { failingSince, lastFailureAt: now, status: 'DISABLED', disabledReason: 'FAILING', updatedAt: now }
            : { failingSince, lastFailureAt: now },
        )
        .where(eq(webhookEndpoints.id, endpointId));
      if (off) {
        await recordInternalEvent(tx, {
          organizationId: endpoint.organizationId,
          type: 'webhook.endpoint.auto_disabled',
          payload: {
            endpointId,
            origin: new URL(endpoint.url).origin,
            failingSince: failingSince.toISOString(),
            lastError,
          },
        });
        await recordAudit(tx, {
          organizationId: endpoint.organizationId,
          action: 'webhook_endpoint.auto_disabled',
          targetType: 'webhook_endpoint',
          targetId: endpointId,
          changes: { failingSince: failingSince.toISOString() },
          actor: SYSTEM_ACTOR,
        });
      }
      return off;
    });
  }

  /** The attempts of one of the organization's deliveries, newest first; undefined for another's. */
  async listAttempts(organizationId: string, deliveryId: string, db: DrizzleDb = this.db) {
    return withTenant(db, organizationId, async (tx) => {
      const [delivery] = await tx
        .select({ id: webhookDeliveries.id })
        .from(webhookDeliveries)
        .where(and(eq(webhookDeliveries.id, deliveryId), eq(webhookDeliveries.organizationId, organizationId)));
      if (!delivery) return undefined;
      return tx
        .select()
        .from(webhookDeliveryAttempts)
        .where(eq(webhookDeliveryAttempts.deliveryId, deliveryId))
        .orderBy(desc(webhookDeliveryAttempts.attemptedAt), desc(webhookDeliveryAttempts.attemptNumber));
    });
  }

  /**
   * Queues again up to `limit` of an endpoint's DEAD_LETTER deliveries created since `since`, oldest
   * first, test pings left out (OCT-429). Returns how many, and whether more were left.
   */
  async replayDeadLetters(
    organizationId: string,
    endpointId: string,
    since: Date,
    limit: number,
    db: DrizzleDb = this.db,
  ): Promise<{ replayed: number; more: boolean }> {
    return withTenant(db, organizationId, async (tx) => {
      const due = await tx
        .select({ id: webhookDeliveries.id })
        .from(webhookDeliveries)
        .innerJoin(organizationEvents, eq(organizationEvents.id, webhookDeliveries.eventId))
        .where(
          and(
            eq(webhookDeliveries.organizationId, organizationId),
            eq(webhookDeliveries.endpointId, endpointId),
            eq(webhookDeliveries.status, 'DEAD_LETTER'),
            gte(webhookDeliveries.createdAt, since),
            ne(organizationEvents.type, 'webhook.test'),
          ),
        )
        .orderBy(asc(webhookDeliveries.createdAt))
        .limit(limit + 1)
        .for('update', { of: webhookDeliveries });
      const more = due.length > limit;
      const ids = due.slice(0, limit).map((row) => row.id);
      if (ids.length > 0) {
        const now = new Date();
        await tx
          .update(webhookDeliveries)
          .set({ status: 'PENDING', attemptCount: 0, nextAttemptAt: now, lastError: null, updatedAt: now })
          .where(and(inArray(webhookDeliveries.id, ids), eq(webhookDeliveries.status, 'DEAD_LETTER')));
        await recordAudit(tx, {
          organizationId,
          action: 'webhook_delivery.bulk_replayed',
          targetType: 'webhook_endpoint',
          targetId: endpointId,
          changes: { since: since.toISOString(), count: ids.length },
        });
      }
      return { replayed: ids.length, more };
    });
  }

  async scheduleRetry(id: string, nextAttemptAt: Date, responseStatus: number | null, error: string) {
    await this.ofDelivery(id, (tx) =>
      tx
        .update(webhookDeliveries)
        .set({
          status: 'PENDING',
          nextAttemptAt,
          lastResponseStatus: responseStatus,
          lastError: error,
          updatedAt: new Date(),
        })
        .where(eq(webhookDeliveries.id, id)),
    );
  }

  async markDeadLetter(id: string, responseStatus: number | null, error: string) {
    await this.ofDelivery(id, (tx) =>
      tx
        .update(webhookDeliveries)
        .set({ status: 'DEAD_LETTER', lastResponseStatus: responseStatus, lastError: error, updatedAt: new Date() })
        .where(eq(webhookDeliveries.id, id)),
    );
  }

  /** Resets a FAILED/DEAD_LETTER delivery back to PENDING for immediate redelivery, same id. */
  async resetForReplay(organizationId: string, id: string, db: DrizzleDb = this.db) {
    return withTenant(db, organizationId, async (tx) => {
      const [updated] = await tx
        .update(webhookDeliveries)
        .set({
          status: 'PENDING',
          attemptCount: 0,
          nextAttemptAt: new Date(),
          lastError: null,
          updatedAt: new Date(),
        })
        .where(eq(webhookDeliveries.id, id))
        .returning({ id: webhookDeliveries.id });
      if (updated)
        await recordAudit(tx, {
          organizationId,
          action: 'webhook_delivery.replayed',
          targetType: 'webhook_delivery',
          targetId: id,
        });
      return updated && deliveryWithEvent(tx, updated.id);
    });
  }
}
