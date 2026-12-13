---
title: Quản lý voucher
description: Phát hành voucher theo hình thức của bạn, tặng voucher và đặt điều khoản hoàn tiền.
---

## Tạo voucher

```ts
const voucher = await client.createVoucher({
  code: 'COFFEE-25',
  title: 'Free coffee',
  pointsCost: 25,
  discountType: 'FREE_ITEM',
  totalSupply: 500,
  expiresAt: '2030-01-01T00:00:00Z',
});
```

`pointsCost` mặc định là 0, tức voucher miễn phí. `status` mặc định là `ACTIVE`, và cũng nhận `DRAFT` hoặc `PAUSED`. `code` không được trùng trong tổ chức của bạn, nếu trùng bạn nhận 409.

Nếu lệnh tạo bị timeout hoặc mất phản hồi, voucher có thể vẫn đã được tạo, và gọi lại sẽ nhận 409 vì trùng `code`. Khi đó, hãy gọi `listVouchers` và tìm voucher theo `code` thay vì tạo lại.

### Phát hành

Đặt `ACTIVE` sẽ ghi điều khoản của voucher lên chain, nơi không ai đổi được nữa. Trước khi chain xác nhận, voucher ở `DRAFT` với `publishStatus: 'PUBLISHING'` và khách chưa nhận được. Hãy đọc lại cho đến khi `publishStatus` là `PUBLISHED`. Nếu là `FAILED`, bạn có thể sửa và kích hoạt lại. Tổ chức của bạn cần có chương trình đã được thiết lập, nếu không bạn nhận 422.

### Hình thức voucher của riêng bạn

Voucher của bạn không nhất thiết phải là một loại giảm giá của OctaP. Hãy mô tả nó trong `terms` theo cách doanh nghiệp bạn vẫn dùng, và bỏ `discountType`:

```ts
await client.createVoucher({
  code: 'SPA-TET',
  title: 'Tet spa package',
  pointsCost: 500,
  terms: { benefit: 'Two treatments for one', weekdaysOnly: true },
});
```

Điều khoản, tiêu đề và mô tả phải vừa trong 8 KB. Chúng công khai trên chain, nên không được chứa dữ liệu cá nhân.

Ngày giờ theo định dạng ISO có giây và múi giờ, ví dụ `2030-01-01T00:00:00Z`.

## Sửa voucher

```ts
await client.updateVoucher(voucher.id, { status: 'PAUSED' });
```

Từ khi bắt đầu phát hành, `code`, `title`, `description`, `pointsCost`, `terms`, loại và giá trị giảm giá, các mốc ngày và `validForDays` không đổi được nữa. Muốn ưu đãi khác, hãy tạo voucher mới. Bạn vẫn đổi được metadata, số lượng, `perMemberLimit` và trạng thái. Số lượng không thể thấp hơn số đã được nhận.

## Tặng voucher

Hãy tặng voucher khi khách hàng không phải tiêu điểm, ví dụ quà tặng hoặc phần thưởng của campaign. Cách trao là do bạn: mã QR, link hay một sự kiện đều có thể dẫn đến lệnh này.

```ts
await client.grantVoucher(voucher.id, {
  organizationEndUserId: memberId,
  idempotencyKey: `gift-${campaignId}-${memberId}`,
});
```

Voucher ở `RESERVED` cho đến khi chain ghi nhận, rồi bạn nhận `voucher.granted`. Khách hàng không cần ký để nhận, nhưng phải ký để dùng. Voucher đã tặng không lấy lại được.

## Đọc voucher

```ts
const vouchers = await client.listVouchers();
const owned = await client.listMemberVouchers(memberId);
```

## Hoàn tiền

Voucher được phát hành kèm chính sách hoàn tiền đang có hiệu lực lúc bắt đầu phát hành, nên chính sách là một phần của lời hứa. Đổi chính sách chỉ ảnh hưởng đến các voucher phát hành sau đó.

Owner của tổ chức đặt chính sách trong console, ở mục **Refund policy**, kèm lý do cho mỗi lần đổi. Không API key nào đổi được chính sách. Server của bạn đọc được nó:

```ts
const policy = await client.getVoucherRefundPolicy();
const versions = await client.listVoucherRefundPolicyHistory({ limit: 10 });
```

| Thiết lập | Mặc định | Ý nghĩa |
| --- | --- | --- |
| `allowUnused` | `true` | Hoàn voucher chưa dùng |
| `allowExpired` | `false` | Hoàn voucher đã hết hạn. Khi bật, mọi key `write` đều hoàn được. |
| `allowRedeemed` | `false` | Hoàn voucher đã dùng, để xử lý ngoại lệ khi chăm sóc khách. Khi bật, mọi key `write` đều hoàn được. |
| `restockUnused` | `true` | Trả voucher về kho. `false` thì voucher đó mất hẳn khỏi kho. |
| `refundWindowDays` | `null` | Số ngày kể từ lúc nhận voucher, không tính ngày biên. `null` là không giới hạn. |

Chính sách là điều kiện duy nhất khi hoàn: key `write` hoàn được mọi thứ chính sách cho phép. Đọc chính sách và lịch sử chỉ cần `read`. Mỗi phiên bản ghi lại người đặt: `createdByUserId` là Owner, hoặc `createdByCredentialId` với phiên bản đặt bằng API key trước khi việc này chuyển sang console.

Để hoàn một lần nhận voucher, hãy [hoàn giao dịch](/vi/guides/earn-and-reverse-points/#hoàn-một-giao-dịch) `REDEEM` của nó, có ID là `transactionId` của lần nhận. Theo chính sách mặc định:

| Voucher lúc hoàn | Kết quả |
| --- | --- |
| `RESERVED` | Bị từ chối vì vẫn đang chờ. Khi thất bại hoặc bị bỏ dở, nó tự được giải phóng. |
| `AVAILABLE`, chưa hết hạn | Bị hủy, trả về kho và hoàn điểm cùng lúc |
| `REDEEMED` hoặc đã hết hạn | 409. Để bù cho thành viên, hãy tích điểm cho họ bằng một lệnh riêng. |
| Đang có lượt dùng | 409, cho đến khi lượt dùng kết thúc |
