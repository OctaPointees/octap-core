---
title: Chương trình và ngân sách
description: Đặt quy tắc tích điểm, nạp thêm ngân sách, đổi mức trần và tỷ lệ tích điểm, và đọc Dashboard với Insights.
---

**Ai làm được:** Owner. Business Developer xem được chương trình nhưng không sửa được.

## Thiết lập chương trình

1. Vào **Loyalty program** và bấm **Set your points rules**.
2. Điền bốn bước:
   - **Point value**: 1 điểm được trừ bao nhiêu tiền ở lần mua sau.
   - **% back**: phần trăm giá trị mỗi đơn hàng được hoàn lại thành điểm, lớn hơn 0% và tối đa 50%.
   - **Points last**: điểm có hạn 6 đến 36 tháng, hoặc **Never expire** (không hết hạn).
   - **Notice for changes**: 30 đến 90 ngày. Thay đổi bất lợi cho thành viên chỉ áp dụng sau ngần ấy ngày kể từ khi bạn thông báo.
   - **Budget** và **Budget cap**: số điểm được phát hành ngay bây giờ, và mức tối đa ngân sách có thể đạt khi nạp thêm. **Member orders a month** và **Average order** chỉ giúp ước lượng hai con số này.
3. Ghi lý do cho con số nào bị đánh dấu, gõ slug của tổ chức để xác nhận, rồi bấm **Set up the program**.

Phần thiết lập áp dụng ngay, không cần duyệt: bạn chỉ cần gõ slug của tổ chức để xác nhận. **Program requests** hiện tiến độ. Khi trạng thái là **Live**, thành viên bắt đầu tích điểm được. Console không đổi được hạn dùng điểm sau khi thiết lập.

## Nạp thêm ngân sách

1. Bấm **Top up budget**.
2. Nhập **Points to add** và lý do, rồi bấm **Top up**.

Nạp thêm được áp dụng ngay, không cần duyệt, trong phạm vi còn trống dưới mức trần. Ngân sách chỉ tăng, không giảm. Mỗi lần chỉ chạy một lệnh nạp. Nếu không đủ chỗ, hãy nâng mức trần trước.

## Đổi mức trần ngân sách

1. Bấm **Raise cap** hoặc **Lower cap**.
2. Nhập **New budget cap** và lý do.
3. Nhập mã được gửi về email đăng nhập.

Mức trần mới áp dụng ngay, không ai duyệt. Mức trần không thể thấp hơn số điểm chương trình đã được cấp.

## Đổi tỷ lệ tích điểm

1. Bấm **Change earn rate**, nhập **New earn rate** và lý do.
2. Gõ slug của organization để xác nhận.

Thay đổi áp dụng không cần duyệt. Tỷ lệ cao hơn có hiệu lực ngay; tỷ lệ thấp hơn có hiệu lực sau thời gian báo trước, và các lần tích điểm trước đó vẫn theo tỷ lệ cũ. Một thay đổi mới sẽ thay thế thay đổi đang chờ đến ngày áp dụng.

## Dashboard

**Dashboard** của Owner hiện việc cần xử lý, **Key figures**, phần **Points budget** còn lại, **Recent activity**, **Active campaigns**, **Top vouchers**, **Voucher pipeline** và các voucher **Closing soon** (sắp đóng). Bấm **Arrange** để ẩn, di chuyển hoặc đổi kích thước từng phần.

Dashboard của Business Developer hiện **Integration setup**, **API keys** và **Webhook health**.

## Insights

**Insights** trả lời câu hỏi "chương trình có hiệu quả không" dựa trên hoạt động đã xác nhận, trong 7, 30, 90 ngày, 1 năm, hoặc khoảng tự chọn:

- **Points**: điểm đã tích, đã dùng, thay đổi ròng và bị hoàn lại.
- **Members**: số thành viên hoạt động so với tổng số đã đăng ký.
- **Vouchers**: số đã nhận, đã dùng và hết hạn chưa dùng.

**What to watch** đánh dấu những con số nên xem kỹ, như ít điểm được dùng hoặc nhiều voucher hết hạn mà chưa dùng.
