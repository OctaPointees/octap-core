---
title: Nhận webhook
description: Đăng ký endpoint, xác minh chữ ký và xử lý mỗi event đúng một lần.
---

Webhook báo cho server của bạn khi có việc đã hoàn tất, nên bạn không phải polling.

## 1. Đăng ký endpoint

Owner của tổ chức đăng ký endpoint trên Console, ở mục **Webhook**, với URL `http` hoặc `https`. Không API key nào đăng ký hay thay đổi được endpoint.

Console chỉ hiện secret ký một lần, ngay sau khi đăng ký, và lại hiện khi Owner xoay secret. Hãy lưu nó ở nơi receiver của bạn đọc được, ví dụ secret manager. Owner cũng chọn được endpoint nhận những loại event nào; mặc định nó nhận mọi loại. Server của bạn kiểm tra được những gì đã đăng ký:

```ts
const endpoints = await client.listWebhookEndpoints(); // không bao giờ gồm secret
```

## 2. Xác minh và xử lý event

Xác minh trên **đúng raw body**. Parse rồi serialize lại JSON có thể làm đổi các byte và hỏng chữ ký.

Truyền header `x-octap-webhook-signature`. Header này ký cả thời điểm gửi cùng body, nên `constructWebhookEvent` từ chối request cũ hơn 5 phút: ai bắt được một request cũng không gửi lại cho bạn sau đó được. Đặt `toleranceSeconds` nếu cần cho phép đồng hồ lệch nhiều hơn.

```ts title="webhook.ts"
import { constructWebhookEvent } from '@octap/sdk';

app.post('/webhooks/octap', async (req, res) => {
  let event;
  try {
    event = constructWebhookEvent(req.rawBody, req.headers['x-octap-webhook-signature'], secret);
  } catch {
    return res.status(401).end();
  }

  // Retry và replay giữ nguyên ID, nên bỏ qua những gì đã xử lý.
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

Kiểu của `event.data` phụ thuộc vào `event.type`. Xem [Webhook events](/vi/reference/webhook-events/).

## Cách gửi

| Hành vi | Chi tiết |
| --- | --- |
| Thành công | Bất kỳ response 2xx nào trong vòng 10 giây |
| Thử lại | Tối đa 9 lần trong khoảng 3 ngày, chờ lâu dần mỗi lần (1, 5 và 30 phút, 2, 5 và 10 giờ, rồi 24 giờ hai lần) |
| Sau lần cuối | Delivery chuyển thành `DEAD_LETTER` |
| Replay | Owner hoặc Business Developer gửi lại một delivery đã dead-letter trên Console, hoặc mọi delivery như vậy của một endpoint kể từ một thời điểm. Delivery được xếp lại hàng, giữ nguyên event ID. |
| Tự tắt | Endpoint có delivery thất bại liên tục 72 giờ mà không lần nào thành công sẽ bị tắt, và Owner cùng các Business Developer được báo trên Console. Delivery của nó chuyển thành `DEAD_LETTER`, sẵn sàng replay khi endpoint được bật lại. |
| Các lần thử | Console hiện từng lần thử của một delivery: trạng thái, thời gian và phần đầu response của bạn. |

Body chứa `id`, `type` và `data` của event, cùng `occurredAt`, `sequence` của event trong tổ chức của bạn (event sau có số lớn hơn), `organizationId` và `apiVersion`.

Mỗi request có các header sau:

| Header | Giá trị |
| --- | --- |
| `x-octap-webhook-signature` | `t=<giây unix>,v1=<hex>`: HMAC-SHA256 của `<t>.<raw body>`, dùng secret của bạn. Sau khi xoay secret có thêm một `v1` cho secret cũ. |
| `x-octap-timestamp` | Chính `t` đó |
| `x-octap-signature` | HMAC-SHA256 dạng hex của riêng raw body. Header cũ, không có thời điểm, sẽ bị bỏ trong một bản phát hành tới |
| `x-octap-event-id` | Không đổi qua các lần retry và replay |
| `x-octap-event-type` | Giống `type` trong body |

## Dựa vào event đã xác nhận

Mọi event đều được xếp hàng trong cùng database transaction với thay đổi mà nó báo, nên không event nào mất khi server sập. `credits.earned` chỉ báo lệnh earn đã được nhận: hãy tính số dư theo `credits.earn.confirmed`, và bắt đầu bán voucher theo `voucher.activated`.

## Quản lý endpoint

Owner tắt, bật và xoay secret của endpoint trên Console. Sau khi xoay, OctaP ký bằng cả hai secret trong 24 giờ, nên hãy cập nhật secret của receiver trong vòng một ngày. Server của bạn theo dõi được delivery:

```ts
const deliveries = await client.listWebhookDeliveries();
```

## Bắt kịp sau khi receiver ngừng chạy

Đọc những gì receiver đã bỏ lỡ bằng `listEvents`, từ `sequence` cuối cùng nó đã xử lý. Một event xuất hiện ở đây một phút sau khi xảy ra, và được giữ 30 ngày. Cần key có scope `read`.

```ts
let after = lastHandledSequence;
for (;;) {
  const page = await client.listEvents({ after });
  for (const event of page.items) await handle(event); // event.id giống id của webhook
  if (page.nextAfter === null) break;
  after = page.nextAfter;
}
```
