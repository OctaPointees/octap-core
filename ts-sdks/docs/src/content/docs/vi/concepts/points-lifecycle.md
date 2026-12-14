---
title: Vòng đời điểm
description: Một lần mua hàng thành điểm như thế nào, và trạng thái chờ với đã xác nhận nghĩa là gì.
---

Sui là nơi ghi chuẩn số điểm đã xác nhận, và giao dịch trên chain cần thời gian. Vì vậy OctaP nhận yêu cầu của bạn trước, rồi báo kết quả khi chain xác nhận.

## Tích điểm

1. **Bạn gửi số tiền mua.** OctaP quy số tiền ra số lần giá trị điểm (làm tròn xuống), rồi tính `floor(floor(purchaseAmount ÷ pointValueVnd) × earnBps ÷ 10000)`, trong đó `earnBps` là % hoàn điểm của chương trình tính theo basis point (300 = 3%) và `pointValueVnd` là giá trị 1 điểm tính bằng ₫. Khi 1 điểm = 1 ₫, công thức là `floor(purchaseAmount × earnBps ÷ 10000)`. Chain nhận `purchase_amount = floor(số tiền mua ÷ giá trị điểm)` và tự áp tỷ lệ. Lần mua quá nhỏ, không đủ 1 điểm nguyên, được ghi là một lần tích điểm `CONFIRMED` với 0 điểm và không gửi lên chain. Lần tích điểm có gắn [campaign](/vi/guides/earn-and-reverse-points/#nhân-điểm-bằng-campaign) được nhân thêm `multiplierBps ÷ 10000`, và chỉ làm tròn một lần trên cả tích.
2. **Số ước tính được giữ lại.** Giao dịch ở trạng thái `PENDING` và số ước tính nằm trong `pendingEarn`. Khách hàng chưa tiêu được số này.
3. **Chain xác nhận.** Khi giao dịch được xác nhận, số điểm thực tế chuyển vào `confirmedBalance`. Nếu thất bại, phần giữ được trả lại và không có điểm nào được cộng.

Ví dụ, đơn 100.000 với 100 basis point (1%) và 1 điểm = 1 ₫ giữ 1.000 điểm ước tính và xác nhận 1.000 điểm. Với 1 điểm = 1.000 ₫ và 0,1% hoàn điểm (10 basis point), đơn 2.500.999 được tính là 2.500 lần giá trị điểm và được 2 điểm, trị giá 2.000 ₫. Số ước tính có thể khác kết quả, nên chỉ tin vào số đã xác nhận.

`earnBps` chỉ thay đổi qua yêu cầu `UPDATE_EARN_RATE` của Owner, và Owner xác nhận yêu cầu bằng cách gõ slug của tổ chức. Một lần tích điểm còn `PENDING` khi tỷ lệ mới đã lên chain sẽ được xác nhận theo tỷ lệ mới, và đó là một lý do khiến số ước tính khác kết quả.

Mỗi lần tích điểm phải nằm trong [ngân sách phát hành](/vi/concepts/issuance-budget/).

## Ý nghĩa của từng trường

| Ở đâu | Field | Khi đang chờ | Sau khi xác nhận |
| --- | --- | --- | --- |
| Kết quả trả về khi tích điểm | `estimatedPoints` | Số ước tính | `null` |
| Kết quả trả về khi tích điểm | `pointsEarned` | `null` | Số điểm thực tế |
| Lịch sử | `pointsAmount` | `null` với lần tích điểm | Số điểm thực tế |
| Lịch sử | `estimatedPoints` | Số ước tính | `null` |
| Số dư | `pendingEarn` | Có tính số ước tính | Đã trả lại |
| Số dư | `confirmedBalance` | Chưa tính | Có tính số điểm thực tế |

Số dư có `stale: true` nghĩa là còn khoản đang chờ, nên một phần số dư có thể còn thay đổi.

## Tiêu điểm

Tiêu điểm đi theo chiều ngược lại: giữ chỗ trước, rồi mới đến chữ ký của khách hàng.

1. **Bạn giữ chỗ.** Server của bạn giữ số điểm, chuyển chúng vào `pendingRedemption`, và nhận transaction bytes.
2. **Khách hàng ký.** Thiết bị của khách ký các bytes đó.
3. **Giao dịch được hoàn tất.** Giao dịch đã ký được gửi lên chain. Chỉ khi chain xác nhận thì `confirmedBalance` mới bị trừ.

Khoản giữ không được ký sẽ được trả lại sau 30 phút. Việc trả lại chạy ở lần đọc số dư hoặc giữ chỗ tiếp theo của hội viên đó, và một worker cũng dọn các lần nhận voucher bị bỏ dở. Khoản giữ đã có giao dịch gửi lên chain thì không bao giờ bị trả lại chỉ vì quá hạn.

## Hết hạn

Điểm hết hạn theo chính sách của chương trình. OctaP bỏ điểm hết hạn khỏi số dư ở lần đọc hoặc lần tiêu tiếp theo, kể cả trước khi chain báo về.

## Khi quy định thay đổi

Quy định chương trình (% hoàn điểm, giá trị một điểm, thời hạn điểm) có thể đổi sau khi chương trình chạy. Mỗi thay đổi là một phiên bản có số thứ tự, ngày công bố và ngày có hiệu lực, đọc qua `GET /v1/credits/program/rules`.

- Thay đổi có lợi cho hội viên (% hoàn điểm hoặc giá trị điểm cao hơn, hạn dài hơn, thời gian báo trước dài hơn) áp dụng ngay.
- Thay đổi khiến hội viên nhận ít hơn phải chờ hết thời gian báo trước của chương trình, chọn lúc thiết lập (30–90 ngày, mặc định 30), tính đến từng giây từ lúc Owner gửi. Trước ngày đó, quy định cũ vẫn áp dụng. Ngày đã công bố không bao giờ đổi, kể cả khi thời gian báo trước đổi sau đó.
- Hạn điểm ngắn hơn chỉ áp dụng cho điểm tích từ ngày có hiệu lực; điểm đã tích giữ hạn cũ. Giá trị điểm thấp hơn áp dụng cho mọi điểm khi có hiệu lực.
- Một thay đổi mới cùng loại thay cho thay đổi đang chờ và tính lại thời gian báo trước từ đầu.

`program.rules.scheduled` báo khi một thay đổi được công bố, để bạn báo trước cho khách hàng; `program.rules.changed` báo khi một phiên bản có hiệu lực.

## Hoàn giao dịch

Hoàn giao dịch hủy ngay một lần tích điểm hoặc đổi điểm đã xác nhận trong sổ của OctaP, và nếu giao dịch gốc đã được chain xác nhận thì việc hoàn cũng được ghi lên chain sau đó. Một lần tích điểm chỉ hoàn được khi toàn bộ số điểm của nó chưa bị tiêu, không bị một lần đổi điểm đang chờ giữ lại, và còn hơn 10 phút mới hết hạn, nên việc hoàn không bao giờ làm số dư âm.
