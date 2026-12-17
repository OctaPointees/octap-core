---
title: Tích điểm và hoàn điểm
description: Cộng điểm cho một lần mua, và lấy lại điểm khi hoàn tiền hoặc bị chargeback.
---

## Tích điểm

Gọi từ server của bạn sau khi khách hàng thanh toán. Hãy gửi số tiền, không gửi số điểm: OctaP tự áp dụng tỷ lệ tích điểm của chương trình.

```ts
const earn = await client.earnPoints({
  organizationEndUserId: memberId,
  purchaseAmount: order.totalMinorUnits,
  idempotencyKey: `earn-${order.id}`,
  receiptReference: order.id,
  metadata: { store: 'district-1' },
});
```

`receiptReference` và `metadata` không bắt buộc, và được tính là một phần của request khi dùng lại key.

### Nhân điểm bằng campaign

Owner có thể chạy một campaign có thời hạn trong console, ví dụ "cuối tuần x2 điểm". Lấy các campaign đang chạy bằng [`listCampaigns({ live: true })`](/vi/reference/node/credits/#listcampaigns), cho thu ngân chọn, rồi gửi id của nó:

```ts
await client.earnPoints({
  organizationEndUserId: memberId,
  purchaseAmount: order.totalMinorUnits,
  idempotencyKey: `earn-${order.id}`,
  campaignId: weekendCampaignId,
});
```

Số điểm là `floor(floor(purchaseAmount ÷ pointValueVnd) × earnBps × multiplierBps ÷ 10⁸)`: 100.000 với 100 basis point, 1 điểm = 1 ₫ và x2 (`multiplierBps` 20000) được 2.000 điểm. Hệ số tối đa là x10 và do chain kiểm tra. Id của campaign được ghi lên chain cùng lần tích điểm, và điểm nhân thêm vẫn trừ vào [ngân sách phát hành](/vi/concepts/issuance-budget/).

OctaP không bao giờ tự chọn campaign, và mỗi lần tích điểm chỉ áp dụng tối đa một campaign. Nếu campaign không `ACTIVE`, nằm ngoài thời hạn, hoặc không có hệ số nhân, lệnh bị từ chối với 422 chứ không tích theo tỷ lệ thường, nên máy POS cấu hình sai sẽ lộ ra ngay. `campaignId` là một phần của request khi dùng lại key: thử lại với campaign khác trả 409.

Thời hạn của campaign chỉ quyết định những lần tích điểm nào được nhân. Voucher trong campaign giữ hạn nhận (`expiresAt`) và thời gian dùng (`validForDays`) của riêng nó: muốn voucher kết thúc cùng campaign, hãy đặt `expiresAt` trùng với ngày kết thúc.

### Biết khi nào điểm tiêu được

Phản hồi có trạng thái `PENDING`, hoặc `AWAITING_BUDGET` khi [ngân sách phát hành](/vi/concepts/issuance-budget/) chưa đủ: lượt tích điểm chờ nạp thêm tối đa 72 giờ, rồi được gửi hoặc thất bại. Hãy xử lý theo webhook [`credits.earn.confirmed`](/vi/reference/webhook-events/#creditsearnconfirmed), hoặc đọc lịch sử:

```ts
const {
  items: [latest],
} = await client.listTransactions(memberId, { limit: 1 });
if (latest.status === 'CONFIRMED') {
  showPoints(latest.pointsAmount);
}
```

Lần tích điểm đầu tiên của thành viên cũng mở tài khoản on-chain cho họ, nên có thể lâu hơn các lần sau.

### Các trường hợp bị từ chối

| Status | Ý nghĩa |
| --- | --- |
| 400 | Số tiền không hợp lệ. Lần mua quá nhỏ để được 1 điểm không phải lỗi: kết quả là `CONFIRMED` với `pointsEarned: 0` |
| 403 | Tổ chức hoặc thành viên không hoạt động, hoặc key thiếu `write` |
| 404 | Thành viên không thuộc tổ chức của bạn |
| 409 | Key đã được dùng cho một request khác |
| 422 | Chương trình của tổ chức bạn chưa được thiết lập |

### Khi tích điểm thất bại

Lệnh tích điểm đã được nhận vẫn có thể thất bại trên chain. Khoản giữ được giải phóng, không có gì được cộng, và bạn nhận webhook [`credits.earn.failed`](/vi/reference/webhook-events/#creditsearnfailed).

Key vẫn được tính là đã dùng, nên gửi lại request sẽ nhận lại đúng kết quả `FAILED` đó. Lệnh `FAILED` chắc chắn không cộng điểm nào, nên thử lại với key **mới** là an toàn. Chỉ làm vậy với `FAILED`: sau timeout hoặc trạng thái `PENDING` hay `AWAITING_BUDGET`, hãy giữ nguyên key.

## Hoàn một giao dịch

Hoàn một lần tích điểm đã xác nhận sau khi hoàn tiền hoặc bị chargeback. `reason` là bắt buộc.

```ts
const reversal = await client.reverseTransaction({
  transactionId: earn.transactionId,
  idempotencyKey: `refund-${order.id}`,
  reason: 'Customer returned the order',
});
```

Bạn hoàn được giao dịch `EARN` và `REDEEM` đã xác nhận. Một `EARN` chỉ hoàn được khi toàn bộ điểm của nó chưa bị tiêu, không bị một lần đổi điểm đang chạy giữ lại, và còn hơn 10 phút mới hết hạn, giống quy tắc trên chain. Nếu không, lệnh trả `409`, và bạn bù cho khách theo cách khác ngoài OctaP. Giao dịch `PENDING` không hoàn được: nó sẽ hoàn tất hoặc được giải phóng. Hoàn tác một lượt `AWAITING_BUDGET` sẽ hủy nó: không trừ gì, phản hồi có `pointsAmount: 0`, và lượt đó thất bại với `CANCELLED`.

Để hoàn một lần nhận voucher trả phí, hãy hoàn giao dịch `REDEEM` của nó. Xem [Hoàn tiền](/vi/guides/manage-vouchers/#hoàn-tiền).
