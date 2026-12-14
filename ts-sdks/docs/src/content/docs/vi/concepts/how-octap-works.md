---
title: Cách OctaP hoạt động
description: OctaP vận hành gì, bạn vận hành gì, và ai được phép xác nhận việc gì.
---

OctaP vận hành mọi thứ làm thay đổi điểm và voucher do OctaP giữ. Bạn chọn các giá trị thương mại, và bạn sở hữu đơn hàng, tiền và các cam kết với khách hàng.

## Ai vận hành gì

| Bạn vận hành | OctaP vận hành |
| --- | --- |
| Quy trình thanh toán, đơn hàng và tiền | Core API và các worker |
| Backend của bạn, với `@octap/sdk` | Điểm trên blockchain Sui |
| Website của bạn, với `@octap/browser-sdk` | Dữ liệu voucher, trên chain và trong database của OctaP |
| Giao diện chương trình khách hàng thân thiết | Tài trợ phí giao dịch cho khách hàng |

## Ai xác nhận việc gì

Có hai SDK vì có hai bên giữ quyền khác nhau.

| Hành động | Do ai xác nhận | Bằng cách nào |
| --- | --- | --- |
| Phát điểm | Bạn | API key của bạn, từ server |
| Phát hành hoặc tặng voucher | Bạn | API key của bạn, từ server |
| Tiêu điểm để đổi voucher, hoặc dùng voucher | Khách hàng | Chữ ký của họ, trên thiết bị của họ |
| Tiêu điểm của khách hàng | Khách hàng | Chữ ký của họ, trên thiết bị của họ |

API key của bạn không bao giờ tiêu được điểm của khách hàng. API key có thể giữ chỗ một khoản tiêu và nhận về transaction bytes, nhưng chỉ chữ ký zkLogin của khách hàng mới hoàn tất được giao dịch.

## Dữ liệu chuẩn nằm ở đâu

- **Điểm đã xác nhận nằm trên Sui.** Số dư trên OctaP phản ánh những gì chain đã xác nhận.
- **Điều khoản voucher và voucher của từng khách nằm trên Sui.** Không ai đổi được điều khoản sau khi phát hành, và chỉ khách hàng mới đánh dấu được voucher của mình là đã dùng.
- **Yêu cầu và danh mục voucher nằm trong database của OctaP.** Đó là nơi lưu idempotency key, tồn kho, bản nháp và mã serial.

Vì cách chia này, nhiều lệnh của SDK báo `PENDING` trước. Xem [Vòng đời điểm](/vi/concepts/points-lifecycle/).

## Thuật ngữ chính

| Thuật ngữ | Ý nghĩa |
| --- | --- |
| Organization (tổ chức) | Một merchant. Mọi API key và dữ liệu của nó thuộc đúng một tổ chức. |
| Member (thành viên) | Khách hàng đã đăng ký vào tổ chức của bạn, trong request gọi là `organizationEndUserId`. |
| End user | Một khách hàng trên toàn OctaP, với một `suiAddress`. |
| Program | Chương trình điểm trên chain của tổ chức bạn, gồm cả tỷ lệ tích điểm. |
| Voucher | Một ưu đãi do bạn tạo và phát hành, ở bất kỳ hình thức nào hợp với việc kinh doanh của bạn. |
| Ownership | Voucher của một khách hàng, kèm `serialCode` để tra cứu. |

## Đăng nhập của khách hàng

Khách hàng đăng nhập bằng Google, và zkLogin cấp cho họ một địa chỉ Sui do chính họ kiểm soát, không cần ví. Browser SDK lo toàn bộ việc này qua các route public của OctaP.

OctaP ký token của khách hàng cho riêng tổ chức của bạn, nên token khách đã đưa cho merchant khác sẽ bị backend của bạn từ chối. Hãy coi token là bằng chứng về danh tính của khách, không phải sự đồng ý với bất kỳ việc gì. Xem [Xác minh khách hàng](/vi/guides/verify-a-customer/).
