import { BadRequestException, Injectable } from '@nestjs/common';
import { LATE_COMMIT_WINDOW_MS } from '#domain/events/organization-event-hub.js';
import { OrganizationEventsRepository } from '#infra/db/repositories/events.repository.js';

export const EVENTS_PAGE_DEFAULT = 100;
export const EVENTS_PAGE_MAX = 500;

/**
 * `GET /v1/events` (OCT-429): the organization's webhook events in order, with the `data` their
 * deliveries carry, so a receiver that was down reads what it missed instead of relying on delivery
 * alone. Kept as long as events are (30 days, or while a delivery is still owed). An event shows here
 * a minute after it is recorded.
 */
@Injectable()
export class WebhookEventsService {
  constructor(private readonly events: OrganizationEventsRepository) {}

  /** An `OrganizationWebhookEventPage` of `@octap/contracts`. */
  async list(organizationId: string, query: { after?: string; limit?: string }, now = new Date()) {
    const after = query.after === undefined ? 0 : Number(query.after);
    if (!Number.isSafeInteger(after) || after < 0)
      throw new BadRequestException('after must be a sequence (0 or more)');
    const limit = query.limit === undefined ? EVENTS_PAGE_DEFAULT : Number(query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > EVENTS_PAGE_MAX)
      throw new BadRequestException(`limit must be 1–${EVENTS_PAGE_MAX}`);
    // A minute behind, like the console stream: an event's sequence is taken at insert, so one can
    // commit after a higher one, and a reader paging by `after` would step past it.
    const recordedBefore = new Date(now.getTime() - LATE_COMMIT_WINDOW_MS);
    const rows = await this.events.listWebhookEvents(organizationId, after, limit, recordedBefore);
    return {
      items: rows.map((row) => ({
        id: row.id,
        sequence: Number(row.sequence),
        type: row.type,
        data: row.payload,
        occurredAt: row.createdAt.toISOString(),
      })),
      nextAfter: rows.length === limit ? Number(rows.at(-1)!.sequence) : null,
    };
  }
}
