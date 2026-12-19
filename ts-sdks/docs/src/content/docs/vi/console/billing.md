---
title: Gói và thanh toán
description: Các gói, những gì license giới hạn, thông báo mức sử dụng, mua hoặc gia hạn bằng chuyển khoản, và điều gì xảy ra khi license hết hạn.
---

**Ai làm được:** Owner và Business Developer xem **Plan & Billing**. Chỉ Owner mua hoặc gia hạn.

## Các gói

Có các gói **Trial**, **Starter**, **Growth** và **Enterprise**. Organization mới nhận gói dùng thử miễn phí khi đã xác minh: 14 ngày, có lô voucher, webhook và key sandbox. **Starter** có thêm mọi tính năng còn lại, kể cả **Assistant**; **Growth** có cùng tính năng với hạn mức cao hơn. Gói Enterprise chỉ bán cho công ty đã xác minh. [octap.biz/plans](https://octap.biz/plans), **Plan & Billing** và trang thanh toán hiện giá, giới hạn và tính năng của từng gói.

License giới hạn:

| Giới hạn | Tính những gì | Khi chạm giới hạn |
| --- | --- | --- |
| **Transactions** | Lần tích điểm, giữ điểm tại quầy (POS) và đổi voucher bằng điểm được chấp nhận trong tháng license | Dừng nhận mới khi tới 110% |
| **Members** | Thành viên đang hoạt động, không bị chặn | Từ chối thành viên mới |
| **API keys** | Key đang hoạt động, tính cả key sandbox | Từ chối key mới |
| **Team members** | Owner và các Business Developer | Từ chối người mới |
| **AI tokens** | Token **Assistant** đã dùng trong tháng license, cả câu hỏi và câu trả lời | Câu hỏi mới chờ tới tháng license sau; câu đang trả lời vẫn xong |

License còn quy định các tính năng: **Voucher batches**, **Voucher approval**, **Webhooks**, **MCP apps**, **Assistant**, **Sandbox keys** và **Membership levels**. Nếu thiếu một tính năng, những gì đã có vẫn chạy, chỉ việc dùng mới bị từ chối. Riêng **Sandbox keys** thì khác: thiếu nó, mọi lệnh gọi bằng key sandbox đều bị từ chối, và nút tích, đổi điểm sandbox trong console cũng ngừng. Số dư và lịch sử sandbox vẫn xem và reset được. Key sandbox vẫn tính vào giới hạn **API keys**, nên hãy thu hồi những key không còn dùng. Tháng license tính từ ngày license bắt đầu, không theo tháng dương lịch.

## Mức sử dụng và thông báo

**Usage** hiện số liệu tháng license này so với từng giới hạn, và **Time left** (thời gian còn lại). Owner nhận thông báo khi dùng tới 80% và 100% một giới hạn, và trước khi license hết hạn 30, 7 và 1 ngày.

Owner cũng xem được **Assistant usage** trong 30 ngày gần nhất. Giới hạn AI tokens đếm cùng số token đó theo tháng license.

## Mua hoặc gia hạn

1. Bấm **Choose a plan**, **Renew** hoặc **Change plan**.
2. Chọn gói và thời hạn, rồi bấm **Create payment**.
3. Quét mã VietQR bằng ứng dụng ngân hàng Việt Nam bất kỳ, hoặc tự nhập số tiền và **Content** (nội dung chuyển khoản) chính xác, không thêm gì khác. Thanh toán trong vòng 24 giờ. Số tiền cần chuyển là số trên lần thanh toán, có thể thấp hơn giá niêm yết của gói.

Trang tự cập nhật khi tiền về. Chuyển thiếu? Chuyển phần còn lại với cùng nội dung trong vòng 24 giờ. Chuyển thừa? License vẫn bắt đầu, và OctaP hoàn lại phần chênh lệch.

- **Renewal** (gia hạn) bắt đầu sau license hiện tại và mọi lần gia hạn đã mua. Không mất ngày nào.
- **Upgrade** (nâng gói) bắt đầu ngay khi tiền về; thời gian chưa dùng của gói cũ được quy đổi thành ngày cộng thêm cho gói mới.

Mỗi lúc chỉ có một khoản chờ thanh toán: tạo khoản mới sẽ hủy khoản trước, nên đừng chuyển tiền theo mã QR cũ. **Payments** liệt kê mọi đơn kèm nội dung chuyển khoản. Không có gì tự gia hạn.

## Khi license hết hạn

Trong 7 ngày sau ngày hết hạn, không có gì bị từ chối. Hãy gia hạn trong thời gian ân hạn này.

Sau đó license chuyển sang **Expired**: các lần tích điểm, giữ điểm tại quầy và đổi voucher bằng điểm mới đều bị từ chối. Thành viên vẫn giữ điểm và voucher, và mọi thứ khác vẫn chạy: hoàn điểm, nhận voucher miễn phí, voucher thành viên đang giữ, và console.
