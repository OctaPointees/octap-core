---
title: Ngân sách phát hành
description: Giới hạn số điểm chương trình của bạn được phát ra, và cách nâng giới hạn đó.
---

Ngân sách phát hành là tổng số điểm chương trình của bạn còn được phép phát ra. Ngân sách được ghi trên chain, và mỗi lần tích điểm trừ đi số điểm đã cộng. Nhờ đó, một lỗi code hay một số tiền nhập sai không thể phát điểm vô hạn.

Ngân sách là số điểm, không phải tiền. Nạp thêm (top-up) chỉ tăng con số đó, không có khoản thanh toán nào. Giá trị của số điểm bạn phát ra vẫn là cam kết của bạn với khách hàng.

## Cách hoạt động

1. **Bạn đặt một lần.** Owner chọn ngân sách ban đầu, cùng tỷ lệ tích điểm và thời hạn điểm, trong change request `PROVISION_PROGRAM` để thiết lập chương trình. Cùng request đó có thể đặt **trần ngân sách** (`budgetCap`): tổng mức tối đa chương trình được cấp, tính cả các lần nạp thêm. Trần ít nhất bằng ngân sách ban đầu và mặc định bằng ngân sách ban đầu. System Admin của OctaP duyệt hoặc từ chối request này.
2. **Mỗi lần tích điểm dùng ngân sách.** Một lần tích điểm đã xác nhận trừ đi số điểm của nó. Hoàn một lần tích điểm mà điểm chưa bị tiêu sẽ trả lại số điểm đó.
3. **Không làm mới theo kỳ.** Ngân sách tính cho cả vòng đời chương trình, không theo tháng.

Điểm đã đổi hoặc đã hết hạn không quay lại ngân sách.

## Xem số còn lại

```ts
const budget = await client.getIssuanceBudget();
// budget.remaining, budget.initialBudget, budget.budgetCap, budget.topUpHeadroom, budget.shards, budget.recentTopUps
```

Lệnh này cần scope `read`. Số liệu được đọc từ chain, nên những lần tích điểm đang xử lý chưa bị trừ. Nhận 503 nghĩa là không đọc được chain, hãy thử lại.

Người dùng console đọc cùng dữ liệu qua các route sau:

| Ai | Route |
| --- | --- |
| Thành viên của tổ chức | `GET /v1/console/organizations/:id/budget` |
| System Admin | `GET /v1/platform/organizations/:id/budget` |

## Nạp thêm

Owner của tổ chức gửi số điểm cần nạp kèm lý do:

```http
POST /v1/console/organizations/:id/change-requests
Authorization: Bearer <Google ID token>

{ "requestType": "BUDGET_TOP_UP", "payload": { "amount": 50000 }, "reason": "Campaign in December" }
```

Lần nạp nằm trong trần ngân sách không cần duyệt: request được tạo ở trạng thái `APPROVED`, và một worker ghi nó lên chain ngay. Lần nạp xuất hiện trong `recentTopUps`, và event [`budget.topped_up`](/vi/reference/webhook-events/#thay-đổi-chương-trình-và-ngân-sách) hoặc `budget.top_up.failed` cho biết kết quả. `topUpHeadroom` trong kết quả đọc ngân sách là số điểm còn nạp được ngay lúc này: trần trừ đi ngân sách ban đầu và mọi lần nạp chưa thất bại, kể cả những lần đang xử lý.

Lần nạp vượt trần bị từ chối với 409, và không có gì được ghi lại. Hãy nâng trần trước rồi gửi lại. Mỗi lúc chỉ chạy một lần nạp: khi lần trước còn đang xử lý, hoặc kết thúc ở `UNKNOWN` và đang chờ operator kiểm tra, lần sau bị từ chối với 409. Gửi lại sau khi lần trước đã xong được tính là một lần nạp mới, vẫn trong giới hạn của trần. OctaP không bao giờ tự đề xuất nạp thêm thay bạn, và ngân sách chỉ tăng.

| `recentTopUps[].status` | Ý nghĩa |
| --- | --- |
| `PENDING`, `PROCESSING` | Đang chờ chain |
| `SUBMITTED` | Đã ghi lên chain |
| `FAILED` | Không được ghi, vì chương trình không còn tồn tại |
| `UNKNOWN` | Có thể đã được ghi. Operator phải kiểm tra, và OctaP không bao giờ tự thử lại. |

## Đổi trần ngân sách

Owner đặt trần mới:

```http
POST /v1/console/organizations/:id/change-requests
Authorization: Bearer <Google ID token>

{ "requestType": "PROGRAM_CAP_CHANGE", "payload": { "budgetCap": 2000000 }, "reason": "Season plan" }
```

Trần là quyết định riêng của Owner. Mọi thay đổi, tăng hay giảm, đều áp dụng ngay, không cần System Admin duyệt.

Mỗi thay đổi cần một mã gửi tới email đăng nhập của Owner. Không có mã, request trả 403 `EMAIL_CODE_REQUIRED` và không có gì được ghi lại. Console sẽ hỏi mã rồi gửi lại thay đổi. Một mã dùng được cho các thay đổi của Owner trong tổ chức đó trong 10 phút.

Trần mới phải khác trần hiện tại và không được thấp hơn mức chương trình đã được cấp, nếu không request trả 400: điểm đã ghi trên chain không bao giờ bị thu lại. Trần là giới hạn riêng của OctaP, nên đổi trần không cần giao dịch nào trên chain.

API này không có trong SDK, vì đổi trần dùng phiên đăng nhập console, không dùng API key.

## Nhận cảnh báo trước khi cạn

Vài phút một lần, OctaP kiểm tra và gửi webhook [`budget.low`](/vi/reference/webhook-events/#budgetlow) khi ngân sách đã dùng vượt 80% và 95%. Mỗi lần vượt ngưỡng gửi một event. Nếu một lần nạp đưa mức dùng xuống dưới ngưỡng, cảnh báo đó có thể được gửi lại.

Mức dùng tính trên `capacity`, tức ngân sách ban đầu cộng mọi lần nạp đã ghi lên chain. Nếu có nhiều shard, mức dùng lấy theo shard đầy nhất, vì shard đã cạn sẽ từ chối tích điểm dù các shard khác còn ngân sách. `warningThreshold` trong `getIssuanceBudget` cho biết mức cảnh báo hiện tại.

## Khi hết ngân sách

- **Trước khi nhận yêu cầu:** yêu cầu tích điểm mà ngân sách không đủ sẽ nhận 422, và không có gì được giữ chỗ.
- **Sau khi nhận yêu cầu:** những lần tích điểm đang xử lý không được tính trong bước kiểm tra đó, nên một yêu cầu đã nhận vẫn có thể thất bại. Khi đó bạn nhận webhook [`credits.earn.failed`](/vi/reference/webhook-events/#creditsearnfailed) với `failureCode: 'BUDGET_EXHAUSTED'`.

Để thử lại một lần tích điểm thất bại sau khi nạp thêm, hãy dùng [idempotency key mới](/vi/guides/earn-and-reverse-points/#khi-tích-điểm-thất-bại).

Chương trình có nhiều shard sẽ chia đều ngân sách, và các shard không mượn của nhau. Vì vậy một lần tích điểm có thể bị từ chối dù `remaining` vẫn lớn hơn 0. `shards` cho biết số còn lại của từng shard.
