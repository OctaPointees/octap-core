---
title: Giao dịch và bằng chứng
description: Xem mọi thay đổi điểm, mở trace, kiểm tra giao dịch đã được xác minh, và dùng sandbox.
---

## Transactions

**Transactions** liệt kê mọi thay đổi điểm của thành viên, từ bất kỳ nguồn nào. Dữ liệu được lưu vĩnh viễn và niêm phong mỗi ngày.

| Loại | Ý nghĩa |
| --- | --- |
| **Earned** | Điểm tích được từ một đơn hàng. Campaign hoặc hạng thành viên có thể cộng thêm điểm. |
| **Redeemed** | Điểm đã dùng khi thanh toán hoặc để đổi voucher. |
| **Reversed** | Điểm bị server của bạn hoàn lại, ví dụ khi hủy đơn hoặc hoàn tiền voucher. |
| **Expired** | Điểm đã quá hạn. |
| **Adjusted**, **Transferred** | Các điều chỉnh và chuyển điểm khác. |

Mỗi dòng có trạng thái **Pending**, **Confirmed** hoặc **Failed**. Lọc theo loại, trạng thái và khoảng thời gian, hoặc theo một thành viên, campaign hay API key. **Export CSV** tải danh sách về.

Bấm một dòng để mở trace: các bước phía sau giao dịch, lệnh gọi API đã khởi tạo nó (hoặc ai đã làm trong console), và các webhook đã gửi. Ô tìm kiếm trên thanh trên cùng cũng tra được request ID, transaction ID, serial hoặc mã đơn.

**Ai làm được:** Owner và Business Developer.

## Verified

Giao dịch đã xác nhận hiện huy hiệu **Verified**. Bấm vào để mở bằng chứng:

- **Is it proven**: **Verified. No one can change it now.**, và ai đã ký: khách hàng hay OctaP.
- **Check it yourself**: giao dịch Sui tương ứng, mở được trên một trình duyệt blockchain công khai.
- **Open the sealed day**: ngày mà giao dịch được niêm phong (chỉ Owner). Xem [Hồ sơ và kiểm toán](/vi/console/records-and-audit/).
- **See the full trace**.

Voucher của từng thành viên cũng có huy hiệu này: **Verified: the member received this voucher** (đã nhận) hoặc **Verified: the member used this voucher** (đã dùng).

## Sandbox

Chuyển **Transactions** từ **Live** sang **Sandbox** để xem những gì API key sandbox và các nút thử trong console đã làm. Điểm sandbox là dữ liệu thử riêng: không ảnh hưởng số dư thật của thành viên, không gửi tới webhook, và không được xác minh. Bấm một dòng sandbox sẽ mở thành viên.

Để thử, mở một thành viên, trong mục **Sandbox** nhập **Purchase amount** và bấm **Try a sandbox earn**. Để dùng số điểm đó, nhập **Points to redeem** và **Discount** rồi bấm **Try a sandbox redeem**: lần đổi điểm được hoàn tất ngay, vì không có thiết bị của khách để ký. Cả hai thao tác dùng API key sandbox có quyền ghi mới nhất của bạn, nên hãy tạo key đó trước trong **API keys**. Gói của bạn phải có **Sandbox keys**; nếu không, các nút bị khoá, nhưng vẫn xem và reset được số dư và lịch sử sandbox.

Để xóa, bấm **Reset sandbox**. Mọi số dư và giao dịch sandbox của mọi thành viên bị xóa. Điểm thật không bị ảnh hưởng, và lần xóa được ghi trong **Action history**.

**Ai làm được:** Owner và Business Developer.
