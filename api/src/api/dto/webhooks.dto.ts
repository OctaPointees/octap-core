export interface RegisterWebhookEndpointBodyDto {
  url: string;
  description?: string;
}

export interface SendWebhookTestEventBodyDto {
  /** 1–500 characters, delivered as the event's `data.message`. */
  message: string;
}
