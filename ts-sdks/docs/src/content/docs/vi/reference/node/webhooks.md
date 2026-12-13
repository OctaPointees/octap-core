---
title: Webhook
description: Các method Node SDK cho endpoint webhook, delivery và xác minh chữ ký.
---

Trong console, Owner đăng ký, tắt, bật và đổi secret của endpoint, còn Owner hoặc Business Developer gửi lại các delivery đã vào `DEAD_LETTER`. Không API key nào làm được những việc này, nên SDK chỉ đọc. Xem [Nhận webhook](/vi/guides/receive-webhooks/).

## listWebhookEndpoints

Không kèm secret.

`GET /v1/webhooks/endpoints` · Scope: `read`

```ts
listWebhookEndpoints(options?): Promise<WebhookEndpointDto[]>
```

## listWebhookDeliveries

`GET /v1/webhooks/deliveries` · Scope: `read`

```ts
listWebhookDeliveries(options?): Promise<WebhookDeliveryDto[]>
```

Mỗi delivery có `id`, `endpointId`, `eventType`, `status`, `attemptCount`, `nextAttemptAt`, `lastResponseStatus`, `lastError`, `createdAt` và `updatedAt`.

## listEvents

Đọc các event webhook của tổ chức theo thứ tự, với đúng `data` mà delivery mang theo. Dùng để bắt kịp những gì server nhận đã bỏ lỡ khi ngừng chạy.

`GET /v1/events` · Scope: `read`

```ts
listEvents(params?: { after?: number; limit?: number }, options?): Promise<OrganizationWebhookEventPage>
```

Truyền `sequence` cuối cùng bạn đã xử lý vào `after`, rồi lấy `nextAfter` của từng trang cho tới khi nó là `null`. Một event xuất hiện ở đây sau khi xảy ra một phút và được giữ 30 ngày. Key sandbox luôn nhận trang rỗng. Xem [Nhận webhook](/vi/guides/receive-webhooks/).

## constructWebhookEvent

Kiểm tra chữ ký rồi trả về event đã có kiểu. Dùng ở server nhận webhook. Ném `OctaSdkError` nếu chữ ký thiếu hoặc sai.

```ts
constructWebhookEvent(rawBody: string, signature: string | undefined, secret: string): WebhookEvent
```

Truyền nguyên body thô nhận được, đừng truyền JSON đã chuyển lại thành chuỗi. Xem [Sự kiện webhook](/vi/reference/webhook-events/).

## verifyWebhookSignature

Kiểm tra chữ ký mà không đọc nội dung body.

```ts
verifyWebhookSignature(rawBody: string, signature: string, secret: string): boolean
```
