---
title: Đổi điểm khi thanh toán
description: Cho khách hàng tiêu điểm trực tiếp tại điểm bán hàng.
---

Dùng khi khách hàng trả bằng điểm thay vì voucher. Luồng này giống nhận voucher trả phí: server của bạn giữ điểm, rồi khách hàng ký.

## 1. Giữ điểm trên server

`pointsAmount` ở đây là số điểm thật.

```ts
const reservation = await client.reservePosRedemption({
  organizationEndUserId: memberId,
  pointsAmount: 500,
  idempotencyKey: `pos-${order.id}`,
  orderReference: order.id,
  discountAmount: 50000,
  currency: 'VND',
});
```

`orderReference`, `discountAmount` và `currency` cho biết số điểm này đổi lấy gì. Chúng được băm vào giao dịch khách hàng ký, nên chain ghi lại mỗi lần tiêu điểm là cho đơn hàng nào và giảm bao nhiêu. Hãy cho khách hàng xem đúng mức giảm đó trước khi ký. `orderReference` không được chứa dữ liệu cá nhân.

Gửi `digest` và `transactionBytes` xuống thiết bị của khách hàng. Nếu key này đã xử lý xong, cả hai là `null` và `status` cho biết kết quả.

Thành viên cần đủ điểm dùng được, địa chỉ Sui đã liên kết và tài khoản on-chain, được tạo ở lần tích điểm đầu tiên. Nếu không, bạn nhận 400.

## 2. Ký trên thiết bị của khách hàng

```ts
const signature = await auth.signTransaction(reservation.transactionBytes);
```

`signTransaction` từ chối bytes có người gửi không phải là khách hàng đang đăng nhập, với mã `wrong-account`. Trong sandbox (server của bạn giữ điểm bằng key `octap_test_`) không có transaction nào để ký: hàm trả về `'sandbox'` ngay, nên cùng một đoạn code thanh toán chạy trọn luồng.

## 3. Hoàn tất

Gửi chữ ký về server và hoàn tất ở đó, hoặc hoàn tất ngay từ thiết bị của khách hàng. Chữ ký của khách cho phép lệnh này, không phải API key của bạn.

```ts
const result = await client.finalizePosRedemption({
  digest: reservation.digest,
  signature,
});
// result.pointsRedeemed, result.newBalance, result.blockchainDigest
```

Ở đây hãy dùng hai lệnh gọi riêng này. `auth.signAndFinalize` chỉ dùng cho nhận voucher, vì nó yêu cầu `status: 'RESERVED'`, còn lần giữ điểm này có trạng thái `PENDING`.

## Khi có sự cố

| Bạn thấy | Cần làm |
| --- | --- |
| 404 khi hoàn tất | Lần giữ điểm đã hết hạn, hoặc đã hoàn tất. Đọc lịch sử trước khi giữ điểm lại. |
| 409 khi hoàn tất | Đã được giải phóng, hoặc một digest khác đang được xử lý. Đọc lịch sử trước. |
| 400 khi hoàn tất | Có thể đã thất bại on-chain hoặc sau khi gửi. Đọc lịch sử trước khi thử lại. |
| Timeout hoặc 5xx | Chưa rõ kết quả. Đọc lịch sử, hoặc giữ điểm lại với cùng key. |

Điểm đang giữ mà không được ký sẽ được giải phóng sau 30 phút.
