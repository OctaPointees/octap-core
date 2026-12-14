---
title: Xử lý sự cố
description: Các thông báo thường gặp trong console, nguyên nhân, và cách khắc phục.
---

Mỗi dòng gồm thông báo bạn thấy, nguyên nhân, và cách xử lý. Thông báo được giữ nguyên tiếng Anh như trên console.

## Bắt đầu

| Bạn thấy | Nguyên nhân | Cách xử lý |
| --- | --- | --- |
| "Created, not verified yet. Open it to verify it and start using it." | Organization chưa xác minh, nên chỉ mở được trang xác minh. | Bấm **Verify organization**. Xem [Thiết lập doanh nghiệp](/vi/console/set-up-your-business/#xác-minh-doanh-nghiệp). |
| "That try did not pass" | Lần kiểm tra phát hiện vấn đề, ví dụ "No face was found in the camera photos." | Làm theo hướng dẫn dưới lý do, rồi thử lại. Sau lần thử cuối, OctaP xem xét thủ công. |
| "The CCCD does not belong to the company's legal representative, so the company can't be verified automatically." | Công ty chỉ được xác minh bởi người đại diện có tên trên giấy chứng nhận. | Người đại diện tự xác minh bằng tài khoản của họ. Trường hợp này OctaP xem xét thủ công. |
| "You already have 5 of 5 organizations…" | Tài khoản đã đạt giới hạn, tính cả các organization đang chờ duyệt. | Nhờ OctaP lưu trữ một organization không dùng nữa, hoặc nâng giới hạn. |
| "This invitation is for another account" | Bạn đang đăng nhập bằng tài khoản Google khác. | Đăng nhập bằng tài khoản Google đã nhận lời mời. |
| "This invitation is no longer available" | Lời mời đã hết hạn, bị hủy, hoặc đã được dùng. | Nhờ Owner bấm **Resend**. |

## Chương trình và thành viên

| Bạn thấy | Nguyên nhân | Cách xử lý |
| --- | --- | --- |
| "No loyalty program yet. The Owner sets it up in Settings." | Quy tắc tích điểm chưa chạy. | Owner thiết lập trong **Settings › Loyalty program**. Xem [Chương trình và ngân sách](/vi/console/program-and-budget/). |
| "At most N points fit under the cap. Raise the cap first." | Lần nạp không được vượt mức trần. | Bấm **Raise cap**, rồi nạp lại. |
| "No sites yet, so customers can't sign in." | **Sign-in origins** đang trống. | Thêm website cửa hàng trong **Settings › Customer sign-in**. |
| "… hasn't signed in yet, so they can't receive vouchers." | Thành viên chưa từng đăng nhập từ website của bạn. | Nhờ khách đăng nhập một lần, rồi tặng lại voucher. |

## Voucher và campaign

| Bạn thấy | Nguyên nhân | Cách xử lý |
| --- | --- | --- |
| "Members need at least 24 hours to use it: pick a later closing date" | Thời gian dùng còn lại dưới 24 giờ. | Lùi ngày đóng ra sau. |
| "Approval is now required in this organization. Submit the voucher for approval instead." | Owner vừa bật duyệt trong lúc bạn đang làm. | Bấm **Submit**. |
| "It can't start in the past." | Ngày bắt đầu campaign đã qua. | Chọn thời điểm bắt đầu từ bây giờ trở đi. |

## Quyền truy cập và bảo mật

| Bạn thấy | Nguyên nhân | Cách xử lý |
| --- | --- | --- |
| "Enter the code from your email" | Thay đổi này ảnh hưởng tới khách hàng. Xem [mã xác nhận qua email](/vi/console/team-and-security/#mã-xác-nhận-qua-email). | Nhập 6 số trong email đăng nhập. |
| "That code is wrong or has expired. Check it, or send a new code." | Mã bị gõ sai, đã dùng, hoặc quá hạn. | Bấm **Send a new code**. |
| "Only the Owner can create a live key with write access." | Business Developer không tạo được loại key này. | Tạo key sandbox, hoặc nhờ Owner. |
| "You can't view this section" | Trang hoặc phần này chỉ dành cho Owner. | Nhờ Owner. Xem [ai được làm gì](/vi/console/overview/#ai-được-làm-gì). |
| "Live updates were refused for this organization. Your role may have changed." | Quyền truy cập của bạn đã thay đổi. | Tải lại trang. |

## Gói và thanh toán

| Bạn thấy | Nguyên nhân | Cách xử lý |
| --- | --- | --- |
| "… isn't in your plan." | License không có tính năng đó. | Owner bấm **See plans** và đổi gói. |
| "… have reached your plan's limit. New ones are refused." | Thành viên, API key hoặc thành viên nhóm đã chạm giới hạn. | Thu hồi key không dùng, hoặc đổi gói. |
| "This month's transactions are over your plan's limit (N%). New ones stop at 110%." | Số giao dịch đã vượt giới hạn tháng. | Đổi gói, hoặc chờ sang tháng license mới. |
| "Your … license has expired. New earns and paid voucher claims are refused" | Đã hết 7 ngày ân hạn. | Owner bấm **Renew**. Xem [Gói và thanh toán](/vi/console/billing/). |
| "This payment expired" | Khoản thanh toán không được trả trong 24 giờ. | Bấm **Create a new payment**. Nếu bạn đã chuyển tiền, đừng chuyển lại: khoản đó sẽ được đối chiếu với organization của bạn. |

## Tích hợp

| Bạn thấy | Nguyên nhân | Cách xử lý |
| --- | --- | --- |
| "Turned off by OctaP after 72 hours of failed deliveries." | Endpoint của bạn lỗi liên tục. | Sửa server, rồi Owner bấm **Turn on**. |
| "OctaP no longer has this call. Calls are kept 30 days." | Request log chỉ giữ lệnh gọi 30 ngày. | Xem trong **Transactions** hoặc **Action history**, nơi dữ liệu được lưu vĩnh viễn. |
