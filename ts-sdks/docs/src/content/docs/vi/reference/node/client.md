---
title: Client
description: Tạo và cấu hình client của Node SDK.
---

```ts
import { createOctaPointClient } from '@octap/sdk';

const client = createOctaPointClient({
  baseUrl: process.env.OCTAP_API_URL,
  credentials: { apiKey: process.env.OCTAP_API_KEY },
});
```

`new OctaPointClient(options)` cho kết quả tương tự.

## Tùy chọn

| Tùy chọn | Kiểu | Mô tả |
| --- | --- | --- |
| `baseUrl` | `string` | URL của Core API. Mặc định là `http://localhost:3000`, nên hãy đặt giá trị này khi chạy ngoài máy phát triển. |
| `credentials.apiKey` | `string` | API key của bạn. Gửi trong header `Authorization: Bearer`. |
| `organizationId` | `string` | Gửi trong header `x-organization-id`. Phải khớp với tổ chức của key. |
| `fetchFn` | `typeof fetch` | Thay thế `fetch` toàn cục. |
| `transport` | `RestTransport` | Cách khác để cung cấp `baseUrl` và `fetchFn`. |

Tạo client sẽ ném `OctaSdkError` nếu runtime không có `fetch` và bạn cũng không truyền vào.

## Tùy chọn cho từng lần gọi

Mọi method nhận `RequestOptions` ở tham số cuối.

| Tùy chọn | Kiểu | Mô tả |
| --- | --- | --- |
| `organizationId` | `string` | Ghi đè giá trị của client cho lần gọi này. |
| `signal` | `AbortSignal` | Chỉ dừng việc chờ ở phía bạn, không hoàn tác gì trên OctaP hay chain. |

## Các method

| Nhóm | Method |
| --- | --- |
| [Định danh và điểm](/vi/reference/node/credits/) | `verifyCustomer`, `earnPoints`, `getBalance`, `getIssuanceBudget`, `getLicense`, `listTransactions`, `listOrganizationTransactions`, `getProgram`, `getProgramRules`, `getBalanceReconciliation`, `reservePosRedemption`, `finalizePosRedemption`, `reverseTransaction` |
| [Campaign và hạng thành viên](/vi/reference/node/credits/#listcampaigns) | `listCampaigns`, `getCampaign`, `getMembership`, `getMemberProfile`, `getMemberLevel`, `setMemberLevel` |
| [Voucher](/vi/reference/node/vouchers/) | `createVoucher`, `updateVoucher`, `listVouchers`, `getVoucher`, `createVouchers`, `listVoucherBatches`, `getVoucherBatch`, `activateVoucherBatch`, `pauseVoucherBatch`, `resumeVoucherBatch`, `archiveVoucherBatch`, `claimVoucher`, `getVoucherClaim`, `finalizeVoucherClaim`, `grantVoucher`, `reissueVoucher`, `prepareVoucherUse`, `finalizeVoucherUse`, `listMemberVouchers`, `listVoucherCopies`, `getVoucherTermsLedger`, `getVoucherOwnershipLedger`, `getVoucherRefundPolicy`, `listVoucherRefundPolicyHistory` |
| [Webhook](/vi/reference/node/webhooks/) | `listWebhookEndpoints`, `listWebhookDeliveries`, `listEvents` |

Các hàm sau được import trực tiếp, không phải method của client: `parseVoucherCsv` ([Voucher](/vi/reference/node/vouchers/#parsevouchercsv)), `constructWebhookEvent` và `verifyWebhookSignature` ([Webhook](/vi/reference/node/webhooks/#constructwebhookevent)).

## Ngoài phạm vi

Các route của console và platform dùng phiên đăng nhập portal chứ không dùng API key, nên client này không có. Client cũng không quản lý API key.

## Kiểu dữ liệu

`@octap/sdk` xuất lại các kiểu request, response và webhook của `@octap/contracts`, nên bạn import tất cả từ một chỗ:

```ts
import type { EarnPointsRequest, VoucherDto, WebhookEvent } from '@octap/sdk';
```
