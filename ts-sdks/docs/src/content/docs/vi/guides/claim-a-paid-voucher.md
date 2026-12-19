---
title: Nhận voucher trả phí
description: Đổi điểm của khách hàng lấy voucher, giữa server của bạn và thiết bị của họ.
---

Luồng này dùng cả hai SDK. Server của bạn giữ voucher cho khách, khách hàng ký trên thiết bị của họ, và chain trừ điểm.

| Bước | Ở đâu | Điều gì xảy ra |
| --- | --- | --- |
| 1. Giữ voucher | Server của bạn | Giữ điểm và một voucher trong kho. Voucher ở trạng thái `RESERVED`. |
| 2. Ký và hoàn tất | Trình duyệt của khách hàng | Khách hàng ký, và giao dịch được gửi lên chain. |
| 3. Xác nhận | Server của bạn | Đọc lần nhận cho đến khi nó là `AVAILABLE`. |
| 4. Dùng | Server, rồi trình duyệt | Bạn yêu cầu, khách hàng ký. Điểm không thay đổi ở bước này. |

## 1. Giữ voucher trên server

Xác minh khách hàng trước, và tạo key từ những giá trị không đổi. Thử lại với key này sẽ tiếp tục đúng lần nhận đó.

```ts title="POST /api/claim"
const { memberId, active } = await client.verifyCustomer(idToken);
if (!memberId || !active) throw new Forbidden();

const claim = await client.claimVoucher(voucherId, {
  organizationEndUserId: memberId,
  idempotencyKey: `claim-${memberId}-${voucherId}`,
});

return claim;
```

Lần nhận trả phí trả về `status: 'RESERVED'`, `pointsDeducted: 0`, `digest` và `transactionBytes`. Voucher miễn phí cũng trả về `RESERVED` nhưng không có gì để ký: OctaP tự ghi nó lên chain, rồi `voucher.granted` báo cho bạn khi nó là `AVAILABLE`.

## 2. Ký và hoàn tất trên trình duyệt

```ts
const claim = await (await fetch('/api/claim', { method: 'POST', headers })).json();

if (claim.status === 'RESERVED') {
  try {
    await auth.signAndFinalize(claim);
  } catch (error) {
    if (error.code === 'signing-declined') {
      // Khách huỷ ở hộp xác nhận của OctaP. Chưa trừ gì; cho khách thử lại.
    } else if (error.code === 'outcome-unknown') {
      // Có thể đã thất bại, hoặc vẫn sẽ lên chain. Hãy đọc lại lần nhận, đừng bắt đầu lần mới.
    }
  }
}
```

Private key dùng để ký không bao giờ rời khỏi thiết bị. Trước khi ký, OctaP cho khách xem voucher và số điểm phải trả, rồi chờ khách xác nhận: trang của bạn không cần thêm bước xác nhận riêng. `signAndFinalize` không bao giờ tự thử lại, và chỉ nhận lần nhận `RESERVED` có bytes.

Nếu cần chữ ký mà chưa muốn gửi đi, hãy dùng `auth.signTransaction(claim.transactionBytes)`, rồi gọi `finalizeVoucherClaim` trên server với chữ ký và digest.

## 3. Xác nhận trên server

```ts
const claim = await client.getVoucherClaim(ownershipId);

switch (claim.status) {
  case 'AVAILABLE': // Đã sở hữu. Hiển thị voucher.
  case 'RESERVED':  // Chưa sở hữu. Hiển thị đang chờ, và đọc lại sau.
  case 'CANCELLED': // Thất bại hoặc bị bỏ dở. Điểm và voucher trong kho đã được trả lại. Lúc này dùng key mới là an toàn.
}
```

Trước khi trả kết quả, hãy kiểm tra `organizationEndUserId` của lần nhận đúng là thành viên đã xác minh. API key của bạn đọc được lần nhận của mọi thành viên, và lần nhận có chứa mã serial của voucher.

## 4. Dùng voucher

Dùng voucher cần chữ ký của khách hàng. API key của bạn chỉ gửi được yêu cầu, nên không ai dùng được voucher nếu người giữ không đồng ý.

```ts title="Server của bạn"
const use = await client.prepareVoucherUse({
  serialCode: claim.serialCode,
  idempotencyKey: `use-${order.id}`,
});
return use;
```

```ts title="Trình duyệt của khách hàng"
await auth.signAndFinalizeVoucherUse(use);
```

Hãy giao quyền lợi khi nhận webhook `voucher.redeemed`. Thử lại với cùng key sẽ tiếp tục đúng lượt dùng đó. Nếu khách hàng không ký, hãy chuẩn bị lại với key mới; lượt mới thay thế lượt dùng chưa ký. Lượt dùng không ai ký sẽ kết thúc sau 30 phút và voucher vẫn là `AVAILABLE`. Trong khi đang có lượt dùng, voucher không hoàn được.

Để dùng nhiều voucher của khách hàng cho một đơn hàng, hãy gửi `serialCodes` (tối đa 5) và `orderReference` của bạn. Khách hàng ký một lần, và chain đánh dấu tất cả đã dùng, hoặc không voucher nào:

```ts title="Server của bạn"
const use = await client.prepareVoucherUse({
  serialCodes: order.voucherSerials,
  idempotencyKey: `use-${order.id}`,
  orderReference: order.id,
});
```

```ts title="Trình duyệt của khách hàng"
const { vouchers } = await auth.signAndFinalizeVoucherUse<FinalizedVoucherUses>(use);
```

Mỗi voucher vẫn gửi `voucher.redeemed` riêng, có chung digest và `orderReference`. Voucher nào được dùng chung với nhau và tổng mức giảm là quy tắc của bạn: OctaP chỉ bảo đảm từng voucher thuộc về khách hàng và còn dùng được.

## Quy tắc cho giao diện của bạn

Dù giao diện thế nào, hãy theo các quy tắc sau:

- Voucher `RESERVED` chưa thuộc về khách hàng. Hiển thị là đang chờ cho đến khi nó là `AVAILABLE`.
- Không bao giờ tự thử lại khi chưa rõ kết quả.
- Tiếp tục với cùng key. Chỉ dùng key mới sau `CANCELLED`.
- Lần nhận chưa ký sẽ được giải phóng sau 30 phút, trả lại điểm và voucher trong kho.

Số lần một thành viên nhận được mỗi voucher là `perMemberLimit` của voucher đó (`null` là không giới hạn). Voucher đã dùng hoặc hết hạn vẫn được tính, kể cả khi sau đó được hoàn; voucher đã hủy (gồm voucher chưa dùng đã được hoàn) thì không. Lần nhận vượt giới hạn trả 409; thử lại cùng key không bao giờ bị tính hai lần.
