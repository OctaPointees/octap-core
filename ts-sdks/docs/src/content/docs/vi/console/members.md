---
title: Thành viên
description: Tìm thành viên, chặn hoặc bỏ chặn, quản lý hạng thành viên, chọn cách khách đăng nhập, và những gì thành viên thấy trong cổng thành viên.
---

Khách hàng trở thành thành viên ngay lần đầu đăng nhập từ website của bạn. Nhân viên của bạn nằm ở **Team**, không phải ở đây.

## Tìm thành viên

1. Mở **Members**.
2. Gõ tên, email hoặc số điện thoại vào **Search members**, hoặc lọc theo **Level**.
3. Bấm vào một thành viên để mở **Member details**: **Points available**, điểm đang chờ, **Level**, **Points history**, **Vouchers**, số điện thoại và các thông tin khách đã khai khi đăng ký.

**Ai làm được:** Owner và Business Developer. Owner còn sửa được **Metadata**, tức các trường riêng mà hệ thống của bạn lưu cho thành viên, và **Export CSV** toàn bộ danh sách thành viên.

Việc hoàn điểm không làm ở đây: server của bạn thực hiện qua API. Xem [Tích và hoàn điểm](/vi/guides/earn-and-reverse-points/).

## Chặn hoặc bỏ chặn thành viên

**Ai làm được:** Owner, kèm [mã xác nhận qua email](/vi/console/team-and-security/#mã-xác-nhận-qua-email).

1. Mở thành viên và đổi **Member status** thành **Blocked**.
2. Bấm **Block member**.

Thành viên bị chặn không tích điểm, không dùng điểm, không nhận hay dùng voucher được. Điểm của họ vẫn được giữ. Để bỏ chặn, đổi **Member status** về **Active**.

## Hạng thành viên

**Ai làm được:** Owner, kèm mã xác nhận qua email. Business Developer chỉ xem. Gói của bạn phải có **Membership levels**.

1. Vào **Settings › Membership**.
2. Ở **Who runs the levels**, chọn **Off** (tắt), **OctaP runs the levels** (OctaP tự xếp hạng), hoặc **Your own code** (server của bạn gửi hạng của từng thành viên).
3. Thêm tối đa 20 hạng, từ thấp lên cao, mỗi hạng có **Target** (mốc cần đạt) và hệ số thưởng điểm tùy chọn (1x đến 10x), hoặc chọn **Start from a template**.
4. Chọn **How members move up**: **Points earned** (theo điểm tích), **Money spent** (theo số tiền chi), **Number of purchases** (theo số lần mua) hoặc **By hand** (thủ công).
5. Chọn **How members move down**: **Never** (không bao giờ) hoặc **Every 12 months** (xét lại mỗi 12 tháng).
6. Bấm **Review and save** để xem mỗi hạng sẽ có bao nhiêu thành viên, rồi lưu.

Hệ số thưởng của hạng cộng dồn với hệ số của campaign, tối đa 10x. Để đặt hạng cho một thành viên, mở thành viên đó và bấm **Change level**; **Let the rules decide** trả họ về xếp hạng theo quy tắc.

## Đăng nhập của khách hàng

**Ai làm được:** Owner và Business Developer, kèm mã xác nhận qua email.

Vào **Settings › Customer sign-in**.

- **Sign-in origins**: các website khách được phép đăng nhập, ví dụ `https://shop.example`. Chỉ ghi địa chỉ, không kèm đường dẫn; tối đa 20 website. Nếu để trống, không ai đăng ký được.
- **Details to ask new customers**: ngoài họ tên và số điện thoại, trang đăng nhập hỏi thêm khách mới của cửa hàng những gì: ngày sinh, giới tính, địa chỉ, nghề nghiệp, thu nhập hằng tháng, tình trạng hôn nhân, và có đồng ý nhận ưu đãi qua email, SMS hoặc Zalo không. Khách có thể bỏ trống từng mục. Thông tin khách điền hiện trên trang thành viên và trong file xuất danh sách thành viên.

Chỉ gửi ưu đãi qua kênh mà thành viên đã tích chọn; trang thành viên ghi rõ kênh nào và từ khi nào.

## Cổng thành viên

Thành viên xem điểm, lịch sử và voucher ở mọi cửa hàng dùng OctaP tại **me.octap.biz**. Ở đó họ cũng có thể ngừng chia sẻ số điện thoại với một cửa hàng và bật hoặc tắt nhận ưu đãi theo từng kênh.
