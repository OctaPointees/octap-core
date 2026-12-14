---
title: Receive webhooks
description: Register an endpoint, verify signatures, and process events exactly once.
---

Webhooks tell your server when something settles, so you don't have to poll.

## 1. Register an endpoint

The organization's Owner registers the endpoint in the console: **Webhooks**, then **Add endpoint**, with an `http` or `https` URL. No API key can register or change one.

Adding an endpoint and rotating its secret need a code from the Owner's sign-in email. The console emails a 6-digit code and asks for it before saving. One code covers the Owner's changes in that organization for 10 minutes.

The console shows the signing secret once, right after registering, and again only when the Owner rotates it. Store it where your receiver can read it, such as a secret manager. The Owner can also choose which event types the endpoint receives; by default it receives every type. Your server can check what is registered:

```ts
const endpoints = await client.listWebhookEndpoints(); // never includes the secret
```

## 2. Verify and handle events

Verify against the **exact raw body**. Parsing and re-serializing the JSON can change the bytes and break the signature.

Pass the `x-octap-webhook-signature` header. It signs the time of sending with the body, so `constructWebhookEvent` refuses a request more than 5 minutes old: someone who captured one can't send it to you again later. Set `toleranceSeconds` to allow more clock difference.

```ts title="webhook.ts"
import { constructWebhookEvent } from '@octap/sdk';

app.post('/webhooks/octap', async (req, res) => {
  let event;
  try {
    event = constructWebhookEvent(req.rawBody, req.headers['x-octap-webhook-signature'], secret);
  } catch {
    return res.status(401).end();
  }

  // Retries and replays keep the same ID, so skip what you've handled.
  if (await alreadyProcessed(event.id)) return res.status(200).end();

  switch (event.type) {
    case 'credits.earn.confirmed':
      await creditCustomer(event.data.organizationEndUserId, event.data.pointsAmount);
      break;
    case 'voucher.granted':
      await showVoucher(event.data.organizationEndUserId, event.data.serialCode);
      break;
    case 'voucher.redeemed':
      await markUsed(event.data.serialCode);
      break;
  }

  await markProcessed(event.id);
  res.status(200).end();
});
```

`event.data` is typed by `event.type`. See [Webhook events](/reference/webhook-events/).

## Delivery

| Behavior | Detail |
| --- | --- |
| Success | Any 2xx response within 10 seconds |
| Retries | Up to 9 attempts over about 3 days, waiting longer each time (1, 5 and 30 minutes, 2, 5 and 10 hours, then 24 hours twice) |
| After the last attempt | The delivery becomes `DEAD_LETTER` |
| Replay | The Owner or a Business Developer replays a dead-lettered delivery in the console, or every one of an endpoint since a time. It is re-queued with the same event ID. |
| Turned off | An endpoint whose deliveries have failed for 72 hours with no success is disabled, and the Owner and Business Developers are told in the console. Its deliveries become `DEAD_LETTER`, ready to replay once it is enabled again. |
| Attempts | The console shows each attempt of a delivery: its status, how long it took and the start of your response. |

The body carries the event's `id`, `type` and `data`, with `occurredAt`, its `sequence` in your organization (a later event has a higher one), `organizationId` and `apiVersion`.

Each request carries these headers:

| Header | Value |
| --- | --- |
| `x-octap-webhook-signature` | `t=<unix seconds>,v1=<hex>`: HMAC-SHA256 of `<t>.<raw body>`, using your secret. After a rotation it has a second `v1`, for the old secret. |
| `x-octap-timestamp` | The same `t` |
| `x-octap-signature` | Hex HMAC-SHA256 of the raw body alone. Older; it has no timestamp, and will be removed in a coming release |
| `x-octap-event-id` | Stable across retries and replays |
| `x-octap-event-type` | Same as the body's `type` |

## Rely on confirmed events

Every event is queued in the same database transaction as the change it reports, so none is lost to a crash. `credits.earned` only says an earn was accepted: build balances on `credits.earn.confirmed`, and start selling a voucher on `voucher.activated`.

## Manage endpoints

The Owner disables, enables and rotates the secret of an endpoint in the console. Rotating asks for the email code; disabling and enabling don't. After a rotation OctaP signs with both secrets for 24 hours, so update your receiver's secret within a day. Your server can follow deliveries:

```ts
const deliveries = await client.listWebhookDeliveries();
```

## Catch up after downtime

Read what your receiver missed with `listEvents`, from the last `sequence` it handled. An event shows there a minute after it happens, and is kept for 30 days. It needs a key with the `read` scope.

```ts
let after = lastHandledSequence;
for (;;) {
  const page = await client.listEvents({ after });
  for (const event of page.items) await handle(event); // event.id is the same as the webhook's
  if (page.nextAfter === null) break;
  after = page.nextAfter;
}
```
