---
title: Voucher
description: Tạo và nhập voucher, duyệt và phát hành, tạm dừng, tặng cho thành viên, và đặt chính sách hoàn điểm.
---

**Ai làm được:** Owner và Business Developer tạo và nhập voucher. Chỉ Owner duyệt, tạm dừng, mở lại, sửa số lượng và tặng voucher cho thành viên.

## Tạo voucher

1. Mở **Vouchers** và bấm **New voucher**.
2. Ở **How will members get it?**, chọn **Exchange for points** (đổi bằng điểm), **Gift from you** (bạn tặng) hoặc **Free while stock lasts** (miễn phí đến khi hết).
3. Chọn **Voucher type**: **Percent off**, **Amount off**, **Free item**, **Buy X get Y**, **Free delivery**, **Special price** hoặc **Custom**.
4. Điền **Title**, **Code** (duy nhất, in trên serial của từng thành viên), ưu đãi, **Points to exchange**, ngày và **Stock and limits**. Có thể chọn **Campaign**; voucher chỉ vào được campaign lúc tạo.
5. Bấm **Save draft**, rồi **Activate**, hoặc **Submit** nếu đang bật duyệt.

Bản nháp không hiện với thành viên cho tới khi được phát hành.

## Nhập từ file

1. Bấm **Import CSV**, rồi **Download the template (Excel)**.
2. Điền và lưu dưới dạng CSV UTF-8: tối đa 1 MB và 100 voucher mỗi file.
3. Chọn file và bấm **Check file**. Mỗi dòng hiện là **New**, **Already saved**, **Needs attention** hoặc **Will bring back an archived draft**.
4. Bấm **Create** để lưu các dòng thành bản nháp trong một lô, rồi **Open the batch**.
5. Kiểm tra các bản nháp, rồi bấm **Activate all**, hoặc **Submit batch for approval**.

**Import history** liệt kê mọi lô. Để bỏ một lô, mở nó và bấm **Archive**: các bản nháp bị đóng băng, và không hoàn tác được. Voucher đang chạy vẫn chạy; dùng **Pause all** để ngừng cho nhận. Nhập lại cùng mã sẽ đưa các bản nháp đã lưu trữ trở lại.

## Duyệt voucher

**Ai làm được:** Owner. Gói của bạn phải có **Voucher approval**.

Trong **Vouchers › Voucher settings**, bật **Vouchers need the Owner's approval to go live**. Khi đó voucher của Business Developer hoặc của API key sẽ chờ ở trạng thái **Awaiting approval**. Owner bấm **Approve**, hoặc **Reject** kèm lý do để người gửi xem. Voucher do chính Owner tạo không phải chờ.

## Phát hành và tạm dừng

**Activate** bắt đầu **Publishing**; voucher chuyển sang **Live** khi đã được xác minh. Một lô đầy đủ mất vài phút. Từ lúc đó phần ưu đãi bị **Locked**: chỉ còn **Edit stock and limits** là sửa được. Muốn ưu đãi khác, bấm **Duplicate**.

**Pause** ngừng cho nhận mới; voucher thành viên đang giữ vẫn dùng được. **Resume** mở lại.

Cột **Stage** hiện: Draft, Rejected, Publish failed, Awaiting approval, Publishing, Scheduled, Live, Paused, Claims closed, Sold out, Expired, Archived.

## Quy tắc về ngày

- Ngày bắt đầu không được ở quá khứ.
- Thành viên cần ít nhất 24 giờ để dùng: voucher còn dưới 24 giờ thì không kích hoạt, không cho nhận và không tặng được.
- **Each member's voucher can be used** **Until the closing date** (tới ngày đóng), hoặc **For a number of days after they get it** (trong một số ngày kể từ khi nhận), nhưng không quá ngày đóng.

## Tặng cho thành viên

**Ai làm được:** Owner.

1. Mở voucher, vào **Copies** và bấm **Give to a member**.
2. Tìm theo tên, email hoặc số điện thoại, nhập **Reason** và bấm **Give**.

Voucher phải đang chạy và còn hàng. Thành viên phải đã từng đăng nhập, không bị chặn, và chưa đạt giới hạn mỗi người. Voucher tặng không bao giờ bị thu hồi.

## Hoàn điểm và cấp lại

**Ai làm được:** Owner đặt chính sách trong **Vouchers › Voucher settings › Refund policy**: voucher nào được hoàn điểm (**Unused** chưa dùng, **Expired** hết hạn, **Already used** đã dùng), **Return to stock** (trả lại kho), và **Refund window** (thời hạn hoàn). Bấm **Review and publish** và ghi lý do. Mỗi phiên bản áp dụng cho voucher kích hoạt sau đó; mặc định chỉ hoàn voucher chưa dùng, không giới hạn thời gian.

Việc hoàn điểm không làm trong console. Server của bạn hoàn điểm cho voucher đã đổi bằng điểm, hoặc cấp lại một voucher đã dùng thành voucher mới, bằng API key có quyền đọc và ghi. Mỗi voucher chỉ được hoàn điểm hoặc cấp lại, không bao giờ cả hai. Voucher nhận miễn phí và voucher tặng không bao giờ bị thu hồi. Xem [Quản lý voucher](/vi/guides/manage-vouchers/).

Trạng thái từng voucher của thành viên hiện trong **Copies**: Pending signature, Issuing, Ready, Used, Expired hoặc Cancelled (voucher chưa dùng đã được hoàn điểm).
