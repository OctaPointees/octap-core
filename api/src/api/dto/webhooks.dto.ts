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

export interface ReplayWebhookDeliveriesBodyDto {
  /** An ISO 8601 time: DEAD_LETTER deliveries created at or after it. */
  since: string;
}

export interface SendWebhookTestEventBodyDto {
  /** 1–500 characters, delivered as the event's `data.message`. */
  message: string;
}
