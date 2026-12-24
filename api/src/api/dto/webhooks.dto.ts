export interface RegisterWebhookEndpointBodyDto {
  url: string;
  description?: string;
  /** Only these event types (`WEBHOOK_EVENT_TYPES`); leave it out, or send `null`, for every type. */
  eventTypes?: string[] | null;
}

export interface UpdateWebhookEndpointBodyDto {
  /**
   * Only these event types (`WEBHOOK_EVENT_TYPES`), or `null` for every type.
   * @TJS-type ["array", "null"]
   */
  eventTypes?: string[] | null;
  /** @TJS-type ["string", "null"] */
  description?: string | null;
}

export interface ChangeWebhookEndpointUrlBodyDto {
  /** The http(s) URL its events go to from now on; deliveries still pending go there on their next try. */
  url: string;
}

export interface ReplayWebhookDeliveriesBodyDto {
  /** An ISO 8601 time: DEAD_LETTER deliveries created at or after it. */
  since: string;
}

export interface SendWebhookTestEventBodyDto {
  /** 1–500 characters, delivered as the event's `data.message`. */
  message: string;
}

/**
 * `GET /v1/console/organizations/:id/webhooks/deliveries` (D-14): newest first, 50 unless `limit`
 * (1–200) says otherwise, optionally one endpoint's, one event type's or one status's.
 */
export interface ConsoleWebhookDeliveryQueryDto {
  /** Only deliveries to this endpoint. */
  endpointId?: string;
  /** Only deliveries of this event type, such as `credits.earned`. */
  eventType?: string;
  /** Only deliveries in this state: PENDING, DELIVERED or DEAD_LETTER (any case). */
  status?: string;
  /** How many, 1–200; 50 when left out. */
  limit?: string;
}
