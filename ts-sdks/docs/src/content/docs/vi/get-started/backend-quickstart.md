---
title: Bắt đầu nhanh cho backend
description: Tạo client và tích điểm từ server của bạn.
---

Tích điểm cho một lần mua hàng và đọc kết quả. Bạn cần một API key có scope `write` và `read`, cùng ID của một hội viên đã đăng ký.

## 1. Tạo client

Tạo một client và dùng lại cho mọi lệnh. Đọc key từ biến môi trường, và không bao giờ gửi key xuống trình duyệt.

```ts title="octap.ts"
import { createOctaPointClient } from '@octap/sdk';

export const client = createOctaPointClient({
  baseUrl: process.env.OCTAP_API_URL,
  credentials: { apiKey: process.env.OCTAP_API_KEY },
});
```

## 2. Tích điểm cho một lần mua hàng

Gửi số tiền mua theo đơn vị nhỏ nhất của loại tiền, không gửi số điểm. Dùng idempotency key gắn với lần mua này, ví dụ mã đơn hàng, để gửi lại không bao giờ cộng điểm hai lần.

```ts
const earn = await client.earnPoints({
  organizationEndUserId: memberId,
  purchaseAmount: 100000,
  idempotencyKey: `order-${order.id}`,
  receiptReference: order.id,
});
```

Với tỷ lệ tích điểm 1%, kết quả trả về như sau:

```json
{
  "transactionId": "…",
  "organizationEndUserId": "…",
  "purchaseAmount": 100000,
  "estimatedPoints": 1000,
  "pointsEarned": null,
  "newBalance": 0,
  "status": "PENDING",
  "idempotencyKey": "order-42"
}
```

`status` là `PENDING` vì lần tích điểm đang được gửi lên chain. `newBalance` là số dư đã xác nhận, nên chưa tính lần tích điểm này.

## 3. Đọc kết quả

Đọc số dư và lịch sử của hội viên:

```ts
const balance = await client.getBalance(memberId);
// balance.pendingEarn là 1000 cho đến khi chain xác nhận, sau đó balance.confirmedBalance tăng lên.

const { items: history } = await client.listTransactions(memberId, { limit: 20 });
```

Khi chạy thật, đừng hỏi lại liên tục. Hãy [nhận webhook](/vi/guides/receive-webhooks/) và xử lý `credits.earn.confirmed`, event này cho biết số điểm thực sự được cộng.

## 4. Xử lý lỗi

```ts
import { OctaApiError, OctaNetworkError } from '@octap/sdk';

try {
  await client.earnPoints(request);
} catch (error) {
  if (error instanceof OctaApiError && error.statusCode === 400) {
    // Bị từ chối, không có gì thay đổi.
  } else if (error instanceof OctaNetworkError) {
    // Request có thể đã tới OctaP. Gửi lại với cùng idempotency key.
  } else {
    throw error;
  }
}
```

## Bước tiếp theo

- [Đăng nhập khách hàng](/vi/get-started/frontend-quickstart/) trên website của bạn
- [Nhận voucher trả phí](/vi/guides/claim-a-paid-voucher/), luồng đầy đủ giữa server và trình duyệt
- [Idempotency và khôi phục](/vi/concepts/idempotency-and-recovery/)
