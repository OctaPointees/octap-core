---
title: API key và scope
description: Cách Node SDK xác thực, scope mà mỗi route cần, và giới hạn tần suất.
---

Node SDK gửi key của bạn dưới dạng `Authorization: Bearer <api key>`. Mỗi key thuộc về một tổ chức, nên thông thường bạn không cần truyền ID tổ chức. Nếu truyền, ID đó phải khớp với tổ chức của key, nếu không request sẽ nhận 403.

Giữ key trên server tin cậy. Việc quản lý API key không nằm trong SDK này.

## Scope

Một key có scope `read`, hoặc `read` và `write`. Key thiếu scope cần thiết sẽ nhận 403. Key tạo trong console dùng được mọi method bên dưới mà scope của key cho phép.

Key có scope nào thì làm được việc đó, bất kể ai đang cầm key: route không xét vai trò của người đã tạo key. Trong console, chỉ Owner của tổ chức tạo được key `write`; Business Developer chỉ tạo key `read`.

| Scope | Method của SDK |
| --- | --- |
| `read` | `verifyCustomer`, `getBalance`, `listTransactions`, `listOrganizationTransactions`, `getIssuanceBudget`, `getLicense`, `getProgram`, `getProgramRules`, `getBalanceReconciliation`, `listCampaigns`, `getCampaign`, `getMembership`, `getMemberProfile`, `getMemberLevel`, `getVoucherRefundPolicy`, `listVoucherRefundPolicyHistory`, `listVouchers`, `getVoucher`, `listVoucherBatches`, `getVoucherBatch`, `getVoucherClaim`, `listMemberVouchers`, `listVoucherCopies`, `getVoucherTermsLedger`, `getVoucherOwnershipLedger`, `listWebhookEndpoints`, `listWebhookDeliveries`, `listEvents` |
| `write` | `earnPoints`, `reservePosRedemption`, `reverseTransaction`, `setMemberLevel`, `createVoucher`, `updateVoucher`, `createVouchers`, `activateVoucherBatch`, `pauseVoucherBatch`, `resumeVoucherBatch`, `archiveVoucherBatch`, `claimVoucher`, `grantVoucher`, `reissueVoucher`, `prepareVoucherUse` |
| Không cần | `finalizePosRedemption`, `finalizeVoucherClaim`, `finalizeVoucherUse`: chữ ký của khách hàng cho phép các lệnh này |

`reverseTransaction` hoàn mọi thứ mà chính sách hoàn điểm của tổ chức cho phép, kể cả voucher đã hết hạn hoặc đã dùng nếu chính sách cho phép. Chính sách là điều kiện duy nhất, và chỉ Owner đặt chính sách.

## Việc không key nào làm được

Quản lý webhook endpoint và chính sách hoàn điểm là việc của Owner, trong console: đăng ký, tắt, bật và đổi secret của webhook endpoint, và công bố chính sách hoàn điểm. Business Developer xem được endpoint và các lần gửi ở đó, gửi event thử và gửi lại một lần gửi. Key chỉ đọc được các mục này (`listWebhookEndpoints`, `listWebhookDeliveries`, `getVoucherRefundPolicy`, `listVoucherRefundPolicyHistory`), không bao giờ thay đổi được. Xem [Nhận webhook](/vi/guides/receive-webhooks/) và [Quản lý voucher](/vi/guides/manage-vouchers/).

Key tạo trước khi OctaP bỏ scope `admin` có thể vẫn ghi scope này. OctaP bỏ qua scope đó: key đó chỉ làm được những gì scope `read` và `write` của nó cho phép.

Chỉ cấp cho mỗi service những scope nó thật sự cần.

## Giới hạn tần suất

Giới hạn tính theo cửa sổ cố định 60 giây. Khi vượt giới hạn, bạn nhận 429 kèm header `Retry-After`, và SDK trả giá trị này trong `error.retryAfter`.

| Route | Giới hạn theo | Mặc định mỗi phút |
| --- | --- | --- |
| Route dùng API key | Từng key | 120 |
| Route public, gồm các lệnh hoàn tất (finalize) và đăng nhập của khách hàng | Từng IP | 60 |

Nếu OctaP không kiểm tra được giới hạn, request sẽ nhận 503 thay vì được cho qua.
