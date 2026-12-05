---
title: Ngân sách phát hành
description: Giới hạn số điểm chương trình của bạn được phát, và cách tăng giới hạn đó.
---

Ngân sách phát hành là tổng số điểm mà chương trình của bạn còn được phép phát. Nó nằm trên chain, và mỗi lệnh earn trừ đi số điểm đã cộng. Nó ngăn lỗi code hoặc số tiền sai phát điểm không giới hạn.

Ngân sách là số điểm, không phải tiền. Top-up chỉ tăng con số đó, không có khoản thanh toán nào. Giá trị của số điểm bạn phát vẫn là cam kết của bạn với khách hàng.

## Cách hoạt động

1. **Bạn đặt một lần.** Owner chọn ngân sách ban đầu, cùng tỷ lệ tích điểm và thời hạn điểm, trong change request `PROVISION_PROGRAM` để thiết lập chương trình. Cùng request đó có thể đặt **trần ngân sách** (`budgetCap`): tổng mức tối đa chương trình được cấp, tính cả các lần top-up. Trần ít nhất bằng ngân sách ban đầu, và mặc định bằng nó. System Admin của OctaP duyệt hoặc từ chối request.
2. **Earn dùng ngân sách.** Lệnh earn đã xác nhận trừ số điểm của nó. Đảo một lệnh earn có điểm chưa bị tiêu sẽ trả lại số đó.
3. **Không tự reset.** Ngân sách tính trên toàn bộ vòng đời chương trình, không theo tháng.

Điểm đã redeem hoặc hết hạn không quay lại ngân sách.

## Xem số còn lại

```ts
const budget = await client.getIssuanceBudget();
// budget.remaining, budget.initialBudget, budget.budgetCap, budget.topUpHeadroom, budget.shards, budget.recentTopUps
```

Lệnh này cần scope `read`. Nó đọc từ chain, nên các lệnh earn đang xử lý chưa bị trừ. Nếu nhận 503 nghĩa là không đọc được chain, hãy thử lại.

Người dùng portal đọc cùng dữ liệu qua các route sau:

| Ai | Route |
| --- | --- |
| Thành viên của tổ chức | `GET /v1/console/organizations/:id/budget` |
| System Admin | `GET /v1/platform/organizations/:id/budget` |

## Top-up

Owner của tổ chức gửi số lượng kèm lý do:

```http
POST /v1/console/organizations/:id/change-requests
Authorization: Bearer <Google ID token>

{ "requestType": "BUDGET_TOP_UP", "payload": { "amount": 50000 }, "reason": "Campaign in December" }
```

Top-up nằm trong trần ngân sách không cần duyệt: request được tạo ở trạng thái `APPROVED`, và một worker thực hiện nó trên chain ngay. Nó xuất hiện trong `recentTopUps`, và event [`budget.topped_up`](/vi/reference/webhook-events/#thay-đổi-chương-trình-và-ngân-sách) hoặc `budget.top_up.failed` cho biết kết quả. `topUpHeadroom` trong kết quả đọc ngân sách là số điểm còn top-up được ngay: trần trừ ngân sách ban đầu và mọi lần top-up chưa thất bại, kể cả các lần đang thực hiện.

Top-up vượt trần bị từ chối với 409, và không có gì được ghi lại. Hãy nâng trần trước rồi gửi lại. Mỗi lúc chỉ một top-up được chạy: khi lần trước còn đang thực hiện, hoặc kết thúc `UNKNOWN` và chờ operator đối soát, lần sau bị từ chối với 409. Gửi lại sau khi lần trước đã xong được tính là một top-up mới, vẫn bị trần giới hạn. OctaP không bao giờ đề xuất top-up thay bạn, và ngân sách chỉ tăng.

| `recentTopUps[].status` | Ý nghĩa |
| --- | --- |
| `PENDING`, `PROCESSING` | Đang chờ chain |
| `SUBMITTED` | Đã áp dụng |
| `FAILED` | Chưa áp dụng, vì chương trình không còn tồn tại |
| `UNKNOWN` | Có thể đã áp dụng. Operator phải kiểm tra, và không bao giờ tự thử lại. |

## Đổi trần ngân sách

Owner đề xuất trần mới:

```http
POST /v1/console/organizations/:id/change-requests
Authorization: Bearer <Google ID token>

{ "requestType": "PROGRAM_CAP_CHANGE", "payload": { "budgetCap": 2000000 }, "reason": "Season plan" }
```

Trần có thể tăng hoặc giảm, nhưng không bao giờ thấp hơn mức chương trình đã được cấp: điểm đã nằm trên chain không bao giờ bị thu lại. Trần là giới hạn riêng của OctaP, nên đổi trần không cần giao dịch nào trên chain.

**Tăng trần** là thay đổi ngân sách duy nhất mà System Admin của OctaP luôn phải duyệt, vì chính trần là thứ cho phép top-up không cần duyệt. System Admin duyệt hoặc từ chối tại `POST /v1/platform/change-requests/:id/approve` hoặc `/reject`, bắt buộc có lý do. Mỗi lúc chỉ có một request chờ duyệt. Lúc duyệt, mức đã cấp được kiểm tra lại, nên một lần top-up diễn ra trong lúc request đang chờ có thể khiến việc duyệt thất bại với 409.

**Giảm trần** chỉ làm chương trình an toàn hơn, nên không cần duyệt. Owner xác nhận bằng cách gõ slug của tổ chức vào `confirmation`, và trần mới áp dụng ngay:

```json
{ "requestType": "PROGRAM_CAP_CHANGE", "payload": { "budgetCap": 1500000 }, "reason": "Smaller season", "confirmation": "your-org-slug" }
```

Thiếu slug, hoặc gõ không khớp chính xác, là 400. Trong lúc một yêu cầu tăng trần đang chờ duyệt, yêu cầu giảm trần là 409: cả hai cùng xuất phát từ một mức trần, nên hãy chờ quyết định trước.

API này không nằm trong SDK, vì đề xuất và duyệt dùng phiên portal thay vì API key.

## Nhận cảnh báo trước khi cạn

OctaP kiểm tra vài phút một lần và gửi webhook [`budget.low`](/vi/reference/webhook-events/#budgetlow) khi ngân sách vượt mức đã dùng 80% và 95%. Mỗi lần vượt gửi một event. Top-up đưa mức dùng xuống dưới ngưỡng sẽ cho phép cảnh báo được gửi lại.

Mức dùng được tính trên `capacity`, tức ngân sách ban đầu cộng mọi lần top-up đã áp dụng. Nếu có nhiều shard, nó theo shard đầy nhất, vì shard cạn sẽ từ chối earn dù các shard khác còn ngân sách. `warningThreshold` trong `getIssuanceBudget` cho biết mức hiện tại.

## Khi hết ngân sách

- **Trước khi nhận lệnh:** lệnh earn mà ngân sách không đủ sẽ nhận 422, và không có gì được giữ.
- **Sau khi nhận lệnh:** các lệnh earn đang xử lý không được tính trong bước kiểm tra đó, nên lệnh đã nhận vẫn có thể thất bại. Khi đó bạn nhận webhook [`credits.earn.failed`](/vi/reference/webhook-events/#creditsearnfailed) với `failureCode: 'BUDGET_EXHAUSTED'`.

Để thử lại lệnh earn thất bại sau khi top-up, hãy dùng [idempotency key mới](/vi/guides/earn-and-reverse-points/).

Chương trình có nhiều budget shard sẽ chia đều ngân sách, và shard không mượn nhau. Vì vậy lệnh earn có thể bị từ chối dù `remaining` lớn hơn 0. `shards` cho biết số của từng shard.
