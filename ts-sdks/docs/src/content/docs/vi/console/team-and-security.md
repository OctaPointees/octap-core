---
title: Nhóm và bảo mật
description: Mời Business Developer và Owner, tạm khóa họ, chuyển quyền Owner, mã xác nhận qua email, thông báo, và điều gì xảy ra nếu OctaP tạm ngưng organization.
---

## Mời Business Developer hoặc Owner

**Ai làm được:** Owner.

1. Mở **Team** và bấm **Mời**.
2. Nhập **Email** của tài khoản Google mà người đó dùng để đăng nhập, chọn **Business Developer** hoặc **Owner**, rồi bấm **Gửi lời mời**.
3. Nếu mời Owner, nhập mã xác nhận qua email. Mời Business Developer thì không cần.

OctaP gửi cho họ một đường dẫn qua email. Đường dẫn chỉ dùng được một lần, cho đúng tài khoản Google đó, cho tới khi hết hạn; bạn cũng có thể sao chép và tự gửi. Trong **Pending invitations**, **Resend** gửi lại một đường dẫn mới (đường dẫn cũ hết hiệu lực) và **Revoke** hủy lời mời.

Business Developer lo phần tích hợp: API key, gửi thử webhook, soạn voucher nháp, và xem thành viên. Owner được mời vào có đủ quyền Owner, giống như bạn mời Business Developer rồi bấm **Make Owner**. Xem [ai được làm gì](/vi/console/overview/#ai-được-làm-gì). Gói của bạn giới hạn số thành viên trong nhóm.

## Tạm khóa hoặc khôi phục quyền truy cập

Trong **Team**, bấm **Suspend** cạnh một Business Developer. Họ không mở được organization cho tới khi bạn bấm **Restore**, thao tác này cần mã xác nhận qua email.

## Chuyển quyền Owner

Bấm **Make Owner** cạnh một Business Developer, ghi lý do, rồi bấm **Send for review**. Một System admin của OctaP sẽ duyệt. Khi được duyệt, người đó thành Owner và bạn thành Business Developer.

## Mã xác nhận qua email

Những thay đổi ảnh hưởng tới khách hàng, hoặc mở đường tới dữ liệu của họ, sẽ yêu cầu mã 6 số gửi về email đăng nhập của bạn. Một mã dùng được cho mọi thay đổi dưới đây trong organization đó, trong 10 phút:

- chặn hoặc bỏ chặn thành viên;
- đặt hạng thủ công cho thành viên, hoặc bỏ hạng đã đặt thủ công;
- thiết lập chương trình loyalty (Owner nào cũng làm được, mỗi người với mã của mình);
- đổi mức trần ngân sách;
- đổi các hạng thành viên;
- đổi các thông tin trang đăng nhập hỏi khách;
- kết thúc hoặc lưu trữ campaign;
- thêm webhook endpoint, hoặc đổi secret của nó;
- xuất file CSV hoặc file xuất lớn;
- đổi các website được phép mở cửa sổ đăng nhập;
- mời Owner, hoặc đổi vai trò của đồng nghiệp;
- khôi phục quyền cho nhân viên đã bị tạm khóa.

Những thao tác giảm rủi ro thì không cần mã: tạm khóa đồng nghiệp, thu hồi key, tạm dừng campaign, tắt webhook. Ứng dụng AI không thực hiện được thay đổi nào trong danh sách trên, cũng không tạo được API key hay mời người khác; hãy làm trong console.

## Thông báo

Bấm biểu tượng chuông trên thanh trên cùng, hoặc **View all notifications**. **Needs action** liệt kê việc còn cần người xử lý, cũ nhất trước; mỗi mục tự biến mất khi đã xử lý. Lọc theo **Vouchers**, **Credits**, **Billing**, **Program**, **Requests**, **Webhooks** hoặc **Announcements**, và bấm **Mark all as read** để đánh dấu đã đọc.

Business Developer không nhận thông báo về thanh toán, chương trình hay yêu cầu thay đổi.

## Nếu OctaP tạm ngưng organization

OctaP có thể tạm ngưng một organization, thường báo trước 7 ngày và tối đa 30 ngày. OctaP chỉ tạm ngưng ngay lập tức khi nghi ngờ gian lận, có sự cố bảo mật, hoặc có yêu cầu pháp lý. Owner nhận email, và cả nhóm nhận thông báo.

**Trước ngày đó**, một banner ghi **OctaP will suspend this organization on** kèm ngày. Mọi thứ vẫn hoạt động bình thường cho tới lúc đó.

**Khi đã tạm ngưng:**

- organization hiện **Suspended** trong danh sách của bạn, và các trang của nó không mở được;
- API key ngừng hoạt động, nên khách không tích hay dùng điểm ở cửa hàng được;
- khách vẫn giữ điểm và voucher, và thấy cửa hàng đang tạm dừng. OctaP không báo cho khách; báo gì cho khách là do bạn quyết định;
- điểm hết hạn đúng ngày như thường, không sớm hơn.

Nếu bạn cho rằng đây là nhầm lẫn, hãy viết tới địa chỉ ghi trên banner. Khi OctaP mở lại organization, API key hoạt động trở lại.
