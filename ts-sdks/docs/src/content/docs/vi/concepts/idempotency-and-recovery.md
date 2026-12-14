---
title: Idempotency và khôi phục
description: Cách gửi lại request an toàn, và phải làm gì khi không biết request đã thành công hay chưa.
---

Mạng có thể lỗi sau khi request đã được xử lý xong. Idempotency key giúp gửi lại một request mà không sợ làm hai lần.

## Key hoạt động thế nào

Gửi kèm key với mọi lần tích điểm, giữ chỗ, hoàn giao dịch và nhận voucher trả phí. Key là duy nhất trong tổ chức của bạn. Hãy tạo key từ dữ liệu của chính bạn, ví dụ mã đơn hàng, và lưu key lại trước khi gửi request.

| Bạn gửi | Bạn nhận |
| --- | --- |
| Key mới | Một thao tác mới |
| Cùng key, cùng nội dung request | Kết quả ban đầu, không có thao tác hay webhook thứ hai |
| Cùng key, gửi cùng lúc | Một thao tác. Với tích điểm và nhận voucher, mọi bên gửi đều nhận cùng kết quả đó. |
| Cùng key nhưng nội dung request khác | 409 với tích điểm, giữ chỗ và nhận voucher, và không có gì thay đổi |
| Key đã dùng cho loại thao tác khác | 409, và không có gì thay đổi |

## Khôi phục khi chưa rõ kết quả

Timeout, request bị hủy, lỗi mạng hay lỗi 5xx đều không cho bạn biết chuyện gì đã xảy ra. Request có thể đã được ghi nhận. Vì vậy:

1. **Giữ nguyên key.** Không bao giờ đổi sang key mới, vì như vậy có thể tích điểm hoặc tiêu điểm hai lần.
2. **Đọc trạng thái** bằng `listTransactions`, `getBalance`, `getVoucherClaim` hoặc dữ liệu webhook bạn đã lưu.
3. **Gửi lại request với cùng key** nếu trạng thái vẫn chưa rõ. Cùng key chỉ có thể trả về kết quả ban đầu.

SDK không bao giờ tự gửi lại, nên quyết định này là của bạn.

## Lần tích điểm thất bại

Lần tích điểm `FAILED` vẫn giữ key của nó, và gửi lại request sẽ lại nhận `FAILED`. Vì chắc chắn chưa có điểm nào được cộng, hãy thử lại với key mới. Xem [Khi tích điểm thất bại](/vi/guides/earn-and-reverse-points/#khi-tích-điểm-thất-bại).

## Voucher trả phí

Nhận voucher trả phí theo cùng các quy tắc trên, chỉ thêm bước khách hàng ký ở giữa.

- Voucher `RESERVED` chưa thuộc về khách hàng. Hãy hiển thị là đang chờ.
- Nếu không rõ kết quả bước hoàn tất, hãy đọc lại lần nhận, hoặc gửi lại yêu cầu nhận với **cùng** key.
- Chỉ dùng key mới khi lần nhận đã ở trạng thái `CANCELLED`.

## Thao tác không có key

| Thao tác | Trước khi thử lại |
| --- | --- |
| `finalizeVoucherClaim`, `finalizeVoucherUse`, `finalizePosRedemption` | Dùng lại chữ ký và digest ban đầu, hoặc đọc trạng thái hiện tại. |
| Các lệnh đọc | Thử lại với số lần và thời gian chờ có giới hạn, và chờ hết `retryAfter` sau 429. |

## Hủy request

Truyền `AbortSignal` chỉ khiến code của bạn ngừng chờ. Việc này không hoàn tác gì trên OctaP hay trên chain, nên hãy coi một lệnh ghi bị hủy là chưa rõ kết quả.
