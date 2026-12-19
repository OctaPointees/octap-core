---
title: Tổng quan console
description: Console OctaP dùng để làm gì, từng màn hình trong menu bên trái, và Owner với Business Developer được làm gì ở mỗi màn hình.
---

Console OctaP là nơi doanh nghiệp vận hành chương trình khách hàng thân thiết: quy tắc tích điểm và ngân sách, thành viên, voucher, campaign, và các API key mà hệ thống của bạn dùng. Đăng nhập bằng Google, rồi chọn một organization.

## Các màn hình

Menu bên trái giống nhau với mọi người. Business Developer không thấy mục **Team**.

| Nhóm | Màn hình | Dùng để |
| --- | --- | --- |
| | **Dashboard** | Xem việc cần xử lý. Owner thấy chương trình; Business Developer thấy phần tích hợp. |
| | **Assistant** | Hỏi về chương trình qua khung chat. Xem [Dùng Assistant trong console](/vi/business/use-the-console-assistant/). |
| **Run program** | **Loyalty program** | Quy tắc tích điểm và ngân sách. Mở được trước khi chương trình chạy: Owner thiết lập ở đây. |
| | **Insights** | Chương trình có hiệu quả không: điểm đã tích và đã dùng, thành viên hoạt động, voucher được dùng. |
| | **Members** | Mọi thành viên, điểm, voucher và hạng của họ. |
| | **Membership levels** | Các hạng như Bạc, Vàng, và cách thành viên lên, xuống hạng. |
| | **Transactions** | Mọi thay đổi điểm, thật hoặc sandbox. Bấm một dòng để mở trace. |
| | **Vouchers** | Ưu đãi thành viên đổi bằng điểm, nhận miễn phí, hoặc được bạn tặng. Các lần nhập file và **Voucher settings** (duyệt voucher, chính sách hoàn điểm) cũng ở đây. |
| | **Campaigns** | Khuyến mãi có thời hạn: thưởng thêm điểm, gom nhóm voucher, hoặc cả hai. |
| **Build** | **API keys** | Key mà server của bạn dùng để gọi OctaP. |
| | **Webhooks** | Nơi OctaP gửi sự kiện tới, và kết quả gửi. |
| | **Customer sign-in** | Các website khách đăng nhập, và những gì hỏi khách mới. |
| | **Request log** | Mọi lệnh gọi bằng API key của bạn, lưu 30 ngày. |
| | **MCP apps** | Ứng dụng AI như Claude thay bạn thao tác trong OctaP. |
| **Organization** | **Team** | Những người được mở organization, và lời mời. |
| | **Notifications** | Việc cần bạn xử lý và những gì đã xảy ra. Biểu tượng chuông trên thanh trên cùng cũng mở trang này. |
| | **Audit** | **Action history** và **Sealed records**. |
| | **Plan & Billing** | License, mức sử dụng tháng này, và các lần thanh toán. |
| | **Settings** | Tên và địa chỉ organization, thông tin pháp lý (lấy từ bước xác minh, chỉ xem), và đóng organization. |

Trước khi chương trình chạy, chỉ mở được Dashboard, Loyalty program, Notifications, Team, Plan & Billing và Settings. **Exports** chứa các file lớn bạn đã yêu cầu. Ô tìm kiếm trên thanh trên cùng tìm trang và thành viên, hoặc tra một mã.

## Ai được làm gì

Có hai vai trò: **Owner** (mỗi organization một người) và **Business Developer** (do Owner mời). Owner làm được mọi việc của Business Developer.

| Màn hình | Business Developer | Chỉ Owner |
| --- | --- | --- |
| Dashboard, Insights, Transactions, Request log | Mở và xem | |
| Members | Tìm, mở hồ sơ thành viên, thử tích điểm sandbox | Chặn hoặc bỏ chặn, đặt hạng thủ công, sửa metadata, xuất danh sách thành viên |
| Vouchers | Tạo bản nháp, nhập file, kích hoạt (hoặc gửi duyệt khi bật duyệt), lưu trữ một lần nhập | Duyệt hoặc từ chối, tạm dừng hoặc mở lại, sửa số lượng và giới hạn, tặng cho thành viên |
| Campaigns | Tạo bản nháp, thêm voucher vào | Kích hoạt, tạm dừng, mở lại, kết thúc, lưu trữ |
| API keys | Key sandbox, và key thật chỉ đọc | Key thật có quyền ghi |
| Webhooks | Xem lần gửi, gửi thử, gửi lại lần lỗi | Thêm, sửa, bật hoặc tắt, tạo secret mới |
| MCP apps | **My apps**, **Set up** | **People**, **Activity**, **Settings** |
| Team | Không mở được | Mời, tạm khóa, khôi phục, chuyển quyền Owner |
| Audit | Lịch sử thao tác với API key, webhook và sandbox | Toàn bộ, các ngày đã niêm phong, bản sao Google Drive, tải về |
| Settings | Đổi **Customer sign-in**; xem phần còn lại | Mọi phần khác |
| Plan & Billing | Xem license và mức sử dụng | Mua hoặc gia hạn |
| Exports | Giao dịch, lượt nhận voucher | Thành viên, audit log |

Một số thay đổi còn cần mã gửi về email đăng nhập. Xem [Nhóm và bảo mật](/vi/console/team-and-security/#mã-xác-nhận-qua-email).
