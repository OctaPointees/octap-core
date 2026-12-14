---
title: Hồ sơ và kiểm toán
description: Xem Action history, kiểm tra các ngày đã niêm phong, giữ bản sao riêng trên Google Drive, và tải file xuất.
---

## Action history

**Audit › Action history** cho biết ai đã làm gì: nhóm của bạn, API key, ứng dụng AI và OctaP. Lọc theo **Who**, **Action**, **Item** và ngày. Bấm **View history** trên một voucher, key hoặc endpoint để chỉ xem các thao tác với nó.

**Ai làm được:** Owner xem mọi thao tác và có thể **Export CSV**. Business Developer chỉ thấy các thay đổi với API key, webhook và sandbox.

## Ngày đã niêm phong

**Ai làm được:** Owner.

Mỗi ngày đóng lúc nửa đêm giờ UTC và được niêm phong ngay sau đó, gồm giao dịch, dữ liệu voucher và các thao tác trong ngày. Nếu có gì thay đổi sau đó, việc kiểm tra sẽ phát hiện. **Audit › Sealed records** liệt kê từng ngày với trạng thái **Sealed**, **No activity**, **Waiting to be sealed** hoặc **Changed after sealing**.

OctaP tự kiểm tra lại mỗi ngày đã niêm phong một lần mỗi ngày. Mở một ngày để xem những gì đã được niêm phong, kết quả kiểm tra gần nhất của OctaP, và nút **Run OctaP's check**.

Để kiểm tra mà không cần tin OctaP, đưa kiểm toán viên file **Download for auditor** của một ngày, hoặc **Download full history** cho mọi ngày. Họ chạy công cụ kiểm tra mã nguồn mở của OctaP, không cần tài khoản OctaP. Xem [Kiểm tra một ngày đã niêm phong](/vi/guides/verify-a-sealed-day/).

## Giữ bản sao riêng trên Google Drive

**Ai làm được:** Owner.

1. Trong **Audit › Sealed records**, bấm **Connect Google Drive**.
2. Cho phép OctaP lưu file vào Drive của bạn.
3. Chọn nơi lưu: một thư mục trong Drive của bạn, hoặc **Drive dùng chung (shared drive)** của công ty để hồ sơ thuộc về công ty chứ không thuộc về một cá nhân. Hoặc bấm **Save to My Drive**.

Mỗi ngày đã niêm phong được lưu trong vài phút vào thư mục "OctaP records" ở đó. OctaP chỉ thấy thư mục này, không thấy gì khác trong Drive của bạn. **Change folder** lưu lại mọi ngày vào nơi mới; thư mục cũ giữ nguyên. Bản sao này thuộc về bạn: OctaP không sửa được, và ai cũng đối chiếu được nó với dấu niêm phong. **Open folder** mở thư mục. **Disconnect** ngừng lưu các ngày mới; những gì đã lưu vẫn còn. Nếu việc lưu bị dừng, bấm **Reconnect**, hoặc **Choose folder** khi thư mục đã bị xoá.

Nếu công ty dùng Google Workspace, quản trị viên có thể cần cho phép OctaP trước khi lưu được vào drive dùng chung.

## Exports

**Transactions** và, với Owner, **Members** và **Action history** có nút **Export CSV**; **Vouchers** có **Export claims**. Mỗi lần xuất cần [mã xác nhận qua email](/vi/console/team-and-security/#mã-xác-nhận-qua-email). Báo cáo chương trình hằng ngày (điểm đã tích và đã dùng mỗi ngày) không có nút riêng: Owner hoặc Business Developer lấy file CSV qua [Claude](/vi/business/use-octap-with-claude/) (`export_csv`).

File trên 100.000 dòng sẽ được chuẩn bị trong **Exports** và giữ trong một ngày. Bấm **Download** khi trạng thái là **Ready**.

Request log giữ lệnh gọi trong 30 ngày và Activity của MCP trong 365 ngày. Transactions, voucher của thành viên và Action history được lưu vĩnh viễn.
