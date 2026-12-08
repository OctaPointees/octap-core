---
title: Vòng đời điểm
description: Giao dịch mua trở thành điểm như thế nào, và pending với confirmed nghĩa là gì.
---

Sui là nguồn chuẩn về điểm đã xác nhận, và giao dịch trên chain cần thời gian. Vì vậy OctaP nhận lệnh của bạn trước, rồi báo kết quả khi chain trả lời.

## Earn điểm

1. **Bạn gửi số tiền mua.** OctaP quy số tiền ra số nguyên lần giá trị điểm, rồi tính `floor(floor(purchaseAmount ÷ pointValueVnd) × earnBps ÷ 10000)`, trong đó `earnBps` là % hoàn của chương trình tính theo basis point (300 = 3%) và `pointValueVnd` là giá trị 1 điểm tính bằng ₫. Khi 1 điểm = 1 ₫, công thức chỉ là `floor(purchaseAmount × earnBps ÷ 10000)`. Chain nhận `purchase_amount = floor(số tiền mua ÷ giá trị điểm)` và tự áp tỷ lệ. Lần mua quá nhỏ để được 1 điểm nguyên được ghi là một lượt earn `CONFIRMED` 0 điểm và không gửi lên chain. Lệnh earn có [campaign](/vi/guides/earn-and-reverse-points/#nhân-điểm-bằng-campaign) được nhân thêm `multiplierBps ÷ 10000`, làm tròn một lần trên cả tích.
2. **Số ước tính được giữ lại.** Giao dịch ở trạng thái `PENDING` và số ước tính nằm trong `pendingEarn`. Khách hàng chưa tiêu được.
3. **Chain trả lời.** Khi xác nhận, số thực tế được chuyển vào `confirmedBalance`. Khi thất bại, phần giữ được giải phóng và không có gì được cộng.

Ví dụ, 100.000 với 100 basis point (1%) giữ 1.000 điểm ước tính và xác nhận 1.000 điểm. Số ước tính có thể khác kết quả, nên chỉ tin vào số đã xác nhận.

`earnBps` chỉ đổi qua yêu cầu `UPDATE_EARN_RATE` của Owner, mà Owner xác nhận bằng cách gõ slug của tổ chức. Một lượt earn còn `PENDING` lúc tỷ lệ mới lên chain sẽ được xác nhận theo tỷ lệ mới, và đó là một lý do khiến số ước tính khác kết quả.

Giao dịch làm tròn xuống còn 0 điểm sẽ bị từ chối với 400, vì chain sẽ abort nó. Mỗi lệnh earn cũng phải nằm trong [ngân sách phát hành](/vi/concepts/issuance-budget/).

## Ý nghĩa của từng field

| Ở đâu | Field | Khi đang chờ | Sau khi xác nhận |
| --- | --- | --- | --- |
| Response của earn | `estimatedPoints` | Số ước tính | `null` |
| Response của earn | `pointsEarned` | `null` | Số điểm thực tế |
| Lịch sử | `pointsAmount` | `null` với lệnh earn | Số điểm thực tế |
| Lịch sử | `estimatedPoints` | Số ước tính | `null` |
| Số dư | `pendingEarn` | Gồm số ước tính | Đã giải phóng |
| Số dư | `confirmedBalance` | Chưa gồm | Gồm số điểm thực tế |

Số dư có `stale: true` nghĩa là còn khoản đang chờ, nên một phần có thể còn thay đổi.

## Tiêu điểm

Tiêu điểm đi theo chiều ngược lại: giữ chỗ trước, rồi đến chữ ký của khách hàng.

1. **Bạn giữ chỗ.** Server của bạn giữ số điểm, chuyển chúng vào `pendingRedemption`, và nhận transaction bytes.
2. **Khách hàng ký.** Thiết bị của họ ký các bytes đó.
3. **Giao dịch được finalize.** Giao dịch đã ký được gửi lên chain. Chỉ phán quyết của chain mới trừ `confirmedBalance`.

Khoản giữ không bao giờ được ký sẽ được giải phóng sau 30 phút. Việc giải phóng chạy ở lần đọc số dư hoặc giữ chỗ tiếp theo của thành viên đó, và một worker cũng quét các claim voucher bị bỏ dở. Khoản giữ đã có giao dịch được gửi đi thì không bao giờ được giải phóng chỉ vì quá hạn.

## Hết hạn

Điểm hết hạn theo chính sách chương trình của bạn. OctaP loại điểm hết hạn khỏi số dư ở lần đọc hoặc tiêu tiếp theo, kể cả trước khi chain báo về.

## Khi quy định thay đổi

Quy định chương trình (% hoàn điểm, giá trị một điểm, thời hạn điểm) có thể đổi sau khi chạy. Mỗi thay đổi là một phiên bản có số thứ tự, ngày báo và ngày có hiệu lực, đọc qua `GET /v1/credits/program/rules`.

- Thay đổi có lợi cho hội viên (% hoàn điểm hoặc giá trị điểm cao hơn, hạn dài hơn, thời gian báo trước dài hơn) áp dụng ngay.
- Thay đổi khiến hội viên nhận ít hơn chờ hết thời gian báo trước của chương trình, chọn lúc thiết lập (30–90 ngày, mặc định 30), tính đến từng giây từ lúc Owner gửi. Trước đó quy định cũ vẫn áp dụng. Ngày đã báo không bao giờ đổi, kể cả khi thời gian báo trước đổi sau đó.
- Hạn điểm ngắn hơn chỉ áp dụng cho điểm tích từ ngày đó; điểm đã tích giữ hạn cũ. Giá trị điểm thấp hơn áp dụng cho mọi điểm khi có hiệu lực.
- Thay đổi mới cùng loại thay thế thay đổi đang chờ và tính lại thời gian báo trước.

`program.rules.scheduled` báo khi một thay đổi được công bố, để bạn báo khách hàng; `program.rules.changed` khi một phiên bản có hiệu lực.

## Đảo giao dịch

Reversal đảo một lệnh earn hoặc redeem đã xác nhận trong sổ cái ngay lập tức, và giao dịch gốc đã xác nhận trên chain cũng được phản ánh on-chain sau đó. Một lệnh earn chỉ đảo được khi toàn bộ số điểm của nó chưa bị tiêu, không bị lệnh đổi điểm đang chờ giữ lại, và còn hơn 10 phút mới hết hạn, nên reversal không bao giờ để lại số dư âm.
