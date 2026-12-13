---
title: Webhooks
description: Node SDK methods for webhook endpoints, deliveries and signature verification.
---

In the console, the Owner registers, disables, enables and rotates endpoints, and the Owner or a Business Developer replays dead-lettered deliveries. No API key can, so the SDK only reads them. See [Receive webhooks](/guides/receive-webhooks/).

## listWebhookEndpoints

Doesn't include secrets.

`GET /v1/webhooks/endpoints` · Scope: `read`

```ts
listWebhookEndpoints(options?): Promise<WebhookEndpointDto[]>
```

## listWebhookDeliveries

`GET /v1/webhooks/deliveries` · Scope: `read`

```ts
listWebhookDeliveries(options?): Promise<WebhookDeliveryDto[]>
```

Each delivery has `id`, `endpointId`, `eventType`, `status`, `attemptCount`, `nextAttemptAt`, `lastResponseStatus`, `lastError`, `createdAt` and `updatedAt`.

## listEvents

Reads your organization's webhook events in order, with the same `data` their deliveries carry. Use it to catch up after your receiver was down.

`GET /v1/events` · Scope: `read`

```ts
listEvents(params?: { after?: number; limit?: number }, options?): Promise<OrganizationWebhookEventPage>
```

Pass the last `sequence` you handled as `after`, then each page's `nextAfter` until it is `null`. An event shows a minute after it happens and is kept for 30 days. A sandbox key always gets an empty page. See [Catch up after downtime](/guides/receive-webhooks/#catch-up-after-downtime).

## constructWebhookEvent

Verifies the signature and returns the typed event. Use this on your receiver. Throws `OctaSdkError` if the signature is missing or wrong.

```ts
constructWebhookEvent(rawBody: string, signature: string | undefined, secret: string): WebhookEvent
```

Pass the exact raw body, not re-serialized JSON. See [Webhook events](/reference/webhook-events/).

## verifyWebhookSignature

Checks a signature without parsing the body.

```ts
verifyWebhookSignature(rawBody: string, signature: string, secret: string): boolean
```
