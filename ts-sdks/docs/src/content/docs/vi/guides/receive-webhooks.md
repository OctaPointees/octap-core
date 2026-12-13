---
title: Nhận webhook
description: Đăng ký endpoint, xác minh chữ ký và xử lý mỗi event đúng một lần.
---

Webhook báo cho server của bạn khi một việc đã có kết quả, nên bạn không phải gọi API hỏi đi hỏi lại.

## 1. Đăng ký endpoint

Owner của tổ chức đăng ký endpoint trong console: vào **Webhooks**, bấm **Add endpoint**, nhập URL `http` hoặc `https`. Không API key nào đăng ký hay thay đổi được endpoint.

Thêm endpoint và đổi secret của nó cần mã gửi tới email đăng nhập của Owner. Console gửi mã 6 chữ số qua email và hỏi mã trước khi lưu. Một mã dùng được cho các thay đổi của Owner trong tổ chức đó trong 10 phút.

Console hiện secret ký một lần ngay sau khi đăng ký, và chỉ hiện lại khi Owner đổi secret. Hãy lưu nó ở nơi receiver của bạn đọc được, ví dụ một secret manager. Owner cũng chọn được endpoint nhận những loại event nào; mặc định endpoint nhận mọi loại. Server của bạn xem được những endpoint đã đăng ký:

```ts
const endpoints = await client.listWebhookEndpoints(); // không bao giờ gồm secret
```

## 2. Xác minh và xử lý event

Xác minh trên **đúng raw body**. Đọc JSON ra rồi chuyển lại thành chuỗi có thể làm đổi các byte và hỏng chữ ký.

Truyền header `x-octap-webhook-signature`. Header này ký cả thời điểm gửi cùng body, nên `constructWebhookEvent` từ chối request cũ hơn 5 phút: ai chặn bắt được một request cũng không gửi lại cho bạn về sau được. Đặt `toleranceSeconds` nếu cần chấp nhận đồng hồ lệch nhiều hơn.

```ts title="webhook.ts"
import { constructWebhookEvent } from '@octap/sdk';

app.post('/webhooks/octap', async (req, res) => {
  let event;
  try {
    event = constructWebhookEvent(req.rawBody, req.headers['x-octap-webhook-signature'], secret);
  } catch {
    return res.status(401).end();
  }

  // Lần gửi lại và replay giữ nguyên ID, nên bỏ qua event đã xử lý.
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

Kiểu của `event.data` theo `event.type`. Xem [Sự kiện webhook](/vi/reference/webhook-events/).

## Cách gửi

| Hành vi | Chi tiết |
| --- | --- |
| Thành công | Bất kỳ phản hồi 2xx nào trong vòng 10 giây |
| Thử lại | Tối đa 9 lần trong khoảng 3 ngày, chờ lâu dần mỗi lần (1, 5 và 30 phút, 2, 5 và 10 giờ, rồi 24 giờ hai lần) |
| Sau lần cuối | Delivery chuyển thành `DEAD_LETTER` |
| Replay | Owner hoặc Business Developer gửi lại trong console một delivery đã ở `DEAD_LETTER`, hoặc mọi delivery như vậy của một endpoint kể từ một thời điểm. Delivery được xếp hàng gửi lại, giữ nguyên event ID. |
| Tự tắt | Endpoint có delivery thất bại suốt 72 giờ mà không lần nào thành công sẽ bị tắt, và Owner cùng các Business Developer được báo trong console. Delivery của nó chuyển thành `DEAD_LETTER`, gửi lại được khi endpoint được bật lại. |
| Các lần thử | Console hiện từng lần thử của một delivery: trạng thái, thời gian chạy và phần đầu phản hồi của bạn. |

Body chứa `id`, `type` và `data` của event, cùng `occurredAt`, `sequence` của event trong tổ chức của bạn (event sau có số lớn hơn), `organizationId` và `apiVersion`.

Mỗi request có các header sau:

| Header | Giá trị |
| --- | --- |
| `x-octap-webhook-signature` | `t=<giây unix>,v1=<hex>`: HMAC-SHA256 của `<t>.<raw body>`, dùng secret của bạn. Sau khi đổi secret, header có thêm một `v1` cho secret cũ. |
| `x-octap-timestamp` | Chính `t` đó |
| `x-octap-signature` | HMAC-SHA256 dạng hex của riêng raw body. Header cũ, không có thời điểm, sẽ bị bỏ trong một bản phát hành sắp tới |
| `x-octap-event-id` | Không đổi qua các lần gửi lại và replay |
| `x-octap-event-type` | Giống `type` trong body |

## Dựa vào event đã xác nhận

Mọi event được xếp hàng trong cùng database transaction với thay đổi mà nó báo, nên không event nào bị mất khi server sập. `credits.earned` chỉ báo lệnh tích điểm đã được nhận: hãy tính số dư theo `credits.earn.confirmed`, và chỉ bắt đầu bán voucher khi nhận `voucher.activated`.

## Quản lý endpoint

Owner tắt, bật và đổi secret của endpoint trong console. Đổi secret cần mã từ email; tắt và bật thì không. Sau khi đổi, OctaP ký bằng cả hai secret trong 24 giờ, nên hãy cập nhật secret của receiver trong vòng một ngày. Server của bạn theo dõi được các delivery:

```ts
const deliveries = await client.listWebhookDeliveries();
```

## Bắt kịp sau khi receiver ngừng chạy

Đọc những event receiver đã bỏ lỡ bằng `listEvents`, bắt đầu từ `sequence` cuối cùng nó đã xử lý. Event có ở đây một phút sau khi xảy ra và được giữ 30 ngày. Cần key có scope `read`.

```ts
let after = lastHandledSequence;
for (;;) {
  const page = await client.listEvents({ after });
  for (const event of page.items) await handle(event); // event.id giống id của webhook
  if (page.nextAfter === null) break;
  after = page.nextAfter;
}
```
