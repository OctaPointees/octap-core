---
title: Lỗi
description: Các lớp lỗi mà Node SDK ném ra, và ý nghĩa của từng status code.
---

Mọi lỗi mà SDK ném ra đều kế thừa `OctaSdkError`.

```ts
import { OctaApiError, OctaNetworkError, OctaRequestAbortedError } from '@octap/sdk';
```

| Lớp | Ném ra khi | Đã tới OctaP chưa? |
| --- | --- | --- |
| `OctaApiError` | OctaP trả về một status lỗi | Rồi |
| `OctaNetworkError` | Request hoặc response bị lỗi trên đường truyền. `cause` chứa lỗi gốc. | Có thể |
| `OctaRequestAbortedError` | `AbortSignal` của bạn đã hủy request | Có thể |
| `OctaSdkError` | Không có `fetch`, hoặc chữ ký webhook không hợp lệ | Chưa |

## OctaApiError

| Thuộc tính | Kiểu | Mô tả |
| --- | --- | --- |
| `statusCode` | `number` | HTTP status |
| `statusText` | `string` | |
| `responseBody` | `unknown` | Body đã được đọc thành đối tượng. Đừng ghi nguyên văn vào log. |
| `message` | `string` | Lấy từ body nếu body có |
| `retryAfter` | `string \| undefined` | Header `Retry-After`, tính bằng giây |

## Status code

| Status | Ý nghĩa | Cần làm |
| --- | --- | --- |
| 400 | Request không hợp lệ, hoặc bị một quy tắc từ chối | Sửa request. Với bước hoàn tất, hãy đọc trạng thái trước, vì giao dịch có thể đã được gửi đi. |
| 401 | API key hoặc token khách hàng bị thiếu, sai hoặc hết hạn | Kiểm tra key, hoặc đề nghị khách đăng nhập lại |
| 402 | License của tổ chức bạn không bao gồm việc này. `code` cho biết lý do: `LICENSE_LIMIT_REACHED` (`limit`, `used`, `allowed`: hạn mức của gói), `LICENSE_FEATURE_NOT_INCLUDED` (`feature`), hoặc `LICENSE_EXPIRED` (đã qua 7 ngày gia hạn sau khi license hết hạn: chỉ chặn giao dịch mới) | Nâng gói hoặc gia hạn license. Hạn mức giao dịch của tháng đã dùng hết sẽ được làm mới khi tháng license tiếp theo bắt đầu; xem bằng `getLicense()` |
| 403 | Key thiếu scope, hoặc tổ chức hay thành viên không còn hoạt động | Kiểm tra [scope](/vi/concepts/api-keys-and-scopes/) và trạng thái thành viên |
| 404 | Không tìm thấy trong tổ chức của bạn | Kiểm tra ID |
| 409 | Idempotency key đã dùng cho một request khác, hoặc trạng thái hiện tại không cho phép | Đọc trạng thái. Đừng đổi key để lách lỗi. |
| 422 | Chương trình của tổ chức bạn chưa được thiết lập, hoặc ngân sách phát hành không đủ cho lần tích điểm | Hoàn tất thiết lập chương trình, hoặc [nạp thêm ngân sách](/vi/concepts/issuance-budget/) |
| 429 | Vượt giới hạn tần suất gọi | Chờ `retryAfter` giây |
| 5xx | Lỗi server, chưa rõ kết quả | [Đọc trạng thái trước](/vi/concepts/idempotency-and-recovery/) |
| 503 | OctaP không kiểm tra được giới hạn nên đã từ chối request | Thử lại sau |

Không bao giờ ghi nguyên văn body, token, chữ ký hay API key vào log.
