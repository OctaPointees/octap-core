---
title: Sự kiện webhook
description: Mọi event OctaP gửi, và dữ liệu đi kèm từng event.
---

Mọi event đều có dạng này, và `data` phụ thuộc vào `type`:

```ts
{
  id: string;
  type: WebhookEventType;
  data: …;
  occurredAt: string; // ISO 8601, thời điểm xảy ra
  sequence: number; // thứ tự trong tổ chức của bạn: event sau có số lớn hơn
  organizationId: string;
  apiVersion: string; // phiên bản của body, hiện là "2026-12-06"
}
```

`id` giữ nguyên qua các lần gửi lại, tự động hay thủ công, và giống nhau ở mọi endpoint, nên hãy dùng nó để bỏ qua event trùng. Các delivery có thể đến không đúng thứ tự: khi thứ tự quan trọng, ví dụ hai lần đổi hạng của cùng một khách, hãy so `sequence` (hoặc `occurredAt`).

Endpoint nhận mọi loại event, trừ khi Owner chỉ chọn một số loại. Để đọc các event server của bạn đã bỏ lỡ, xem [Nhận webhook](/vi/guides/receive-webhooks/).

| Event | Gửi khi | Cách gửi |
| --- | --- | --- |
| [`credits.earned`](#creditsearned) | Một lần tích điểm đã được nhận và vẫn đang chờ | Đưa vào hàng đợi cùng lần tích điểm |
| [`credits.earn.confirmed`](#creditsearnconfirmed) | Chain xác nhận một lần tích điểm | Đúng một lần cho mỗi giao dịch |
| [`credits.earn.awaiting_budget`](#creditsearnawaiting_budget) | Một lượt tích điểm đã nhận đang chờ nạp thêm ngân sách | Đưa vào hàng đợi khi bắt đầu chờ |
| [`credits.earn.failed`](#creditsearnfailed) | Một lần tích điểm đã nhận chắc chắn thất bại | Đưa vào hàng đợi cùng lúc ghi nhận thất bại |
| [`credits.redemption.confirmed`](#creditsredemptionconfirmed) | Chain xác nhận một lần tiêu điểm, khi thanh toán hoặc mua voucher trả phí | Đúng một lần cho mỗi giao dịch |
| [`credits.reversed`](#creditsreversed) | Một lần tích điểm hoặc đổi điểm đã xác nhận được hoàn | Đưa vào hàng đợi cùng lần hoàn |
| [`credits.redemption.failed`](#creditsredemptionfailed) | Một lần tiêu điểm sẽ không bao giờ được xác nhận, và điểm đã được trả lại | Đưa vào hàng đợi cùng lúc trả lại điểm |
| [`member.created`](#membercreated) | Một khách tham gia chương trình của bạn lần đầu | Đưa vào hàng đợi cùng lần đăng nhập, mỗi khách một lần |
| [`membership.level.changed`](#membershiplevelchanged) | Hạng thành viên của một khách thay đổi | Đưa vào hàng đợi cùng thay đổi, mỗi thay đổi một lần |
| [`membership.settings.changed`](#membershipsettingschanged) | Owner lưu cài đặt hạng thành viên | Đưa vào hàng đợi cùng lần lưu |
| [`voucher.member_expiring`](#vouchermember_expiring) | Voucher chưa dùng của một khách sẽ hết hạn trong 3 ngày | Kiểm tra mỗi phút, mỗi voucher một lần |
| [`voucher.granted`](#vouchergranted) | Chain ghi nhận một voucher được tặng, nhận miễn phí hoặc cấp lại | Đúng một lần cho mỗi voucher |
| [`voucher.redeemed`](#voucherredeemed) | Khách hàng đã ký và chain đánh dấu voucher đã dùng | Đúng một lần cho mỗi voucher |
| [`activity.unrecognised`](#activityunrecognised) | Tài khoản của khách tiêu điểm, nhận hoặc dùng voucher bằng một giao dịch OctaP không chuẩn bị | Đưa vào hàng đợi khi chain ghi nhận, một lần cho mỗi event của giao dịch |
| [`budget.low`](#budgetlow) | Ngân sách phát hành vượt một mức phần trăm của Owner (mặc định 80% và 95%), hoặc chỉ còn đủ dùng số ngày của Owner trở xuống | Kiểm tra 5 phút một lần, mỗi lần vượt một event, số ngày còn lại tối đa một lần mỗi ngày |
| [`budget.issuance_unusual`](#budgetissuance_unusual) | Hôm nay phát nhiều điểm hơn mức một ngày của Owner, hoặc không phát điểm nào trong số giờ yên lặng của Owner | Kiểm tra 5 phút một lần, tối đa một lần mỗi ngày, một lần mỗi khoảng yên lặng |
| [`points.expiring`](#pointsexpiring) | Điểm của khách sẽ hết hạn trong 30 ngày, rồi trong 7 ngày | Kiểm tra 10 phút một lần, mỗi mốc một lần cho cùng số điểm |
| [`license.usage_threshold`](#licenseusage_threshold) | Số giao dịch, hoặc token AI của Assistant, trong tháng license chạm 80% hoặc 100% hạn mức của license | Đưa vào hàng đợi cùng giao dịch, mỗi mốc một lần mỗi tháng license |
| [`license.expiry_notice`](#licenseexpiry_notice) | License còn 30, 7 hoặc 1 ngày là hết hạn, vào thời gian gia hạn thêm, hoặc đã hết hạn | Kiểm tra 15 phút một lần, mỗi mốc gửi một lần |
| [`program.provisioned` và các thay đổi chương trình, ngân sách khác](#thay-đổi-chương-trình-và-ngân-sách) | Một thay đổi điều khoản chương trình đã được áp dụng, hoặc không | Đưa vào hàng đợi khi worker xử lý xong |
| [`license.activated`, `license.renewed`, `license.upgraded`](#licenseactivated-licenserenewed-và-licenseupgraded) | Chuyển khoản của bạn đã trả cho một đơn license | Đưa vào hàng đợi cùng lần thanh toán, mỗi đơn một lần |
| [`license.payment_needs_attention`](#licensepayment_needs_attention) | Một chuyển khoản cho đơn của bạn không trả được đơn đó | Đưa vào hàng đợi cùng chuyển khoản |
| [`organization.suspension_scheduled` và các event tạm ngưng khác](#event-tạm-ngưng-tổ-chức) | OctaP lên lịch, huỷ, áp dụng hoặc gỡ việc tạm ngưng tổ chức của bạn | Đưa vào hàng đợi cùng thay đổi |
| [`voucher.created` và các event voucher khác](#event-vòng-đời-voucher) | Voucher được tạo, gửi duyệt, trả về, kích hoạt, phát hành thất bại, tạm dừng hoặc lưu trữ | Đưa vào hàng đợi cùng thay đổi |

Event trong hàng đợi vẫn có thể được gửi lại, nên server của bạn có thể nhận cùng một `id` nhiều lần.

## credits.earned

Lần tích điểm đang được đưa lên chain. Hãy chờ `credits.earn.confirmed` rồi mới coi số điểm là tiêu được.

| Trường | Kiểu | Mô tả |
| --- | --- | --- |
| `transactionId` | `string` | |
| `organizationEndUserId` | `string` | |
| `purchaseAmount` | `number` | |
| `estimatedPoints` | `number` | Số ước tính, không phải số được cộng |
| `newBalance` | `number` | Số dư đã xác nhận, chưa gồm lần tích điểm này |
| `campaignId` | `string` | Chỉ có khi một campaign đã nhân điểm cho lần tích điểm này |
| `multiplierBps` | `number` | Tổng hệ số nhân, theo basis point: `10000` (1x) khi không có. Phần thêm của campaign và của hạng thành viên được cộng lại, tối đa 10x |
| `level` | `{ id, name, multiplierBps }` | Chỉ có khi hạng thành viên đã cho thêm điểm |

## credits.earn.confirmed

| Trường | Kiểu | Mô tả |
| --- | --- | --- |
| `transactionId` | `string` | |
| `organizationEndUserId` | `string` | |
| `pointsAmount` | `number` | Số điểm thực sự được cộng trên chain |
| `newBalance` | `number` | Số dư đã xác nhận ngay sau giao dịch này |
| `blockchainDigest` | `string` | |

## credits.earn.failed

Số điểm tạm giữ đã được bỏ và không có điểm nào được cộng. Idempotency key vẫn được tính là đã dùng, nên [muốn thử lại phải dùng key mới](/vi/guides/earn-and-reverse-points/).

| Trường | Kiểu | Mô tả |
| --- | --- | --- |
| `transactionId` | `string` | |
| `organizationEndUserId` | `string` | |
| `purchaseAmount` | `number \| null` | Chỉ `null` với giao dịch cũ |
| `estimatedPoints` | `number` | Số ước tính đã giữ |
| `failureCode` | `'BUDGET_EXHAUSTED' \| 'REJECTED' \| 'CANCELLED'` | `BUDGET_EXHAUSTED`: đã [chờ ngân sách 72 giờ](#creditsearnawaiting_budget) mà không có lần nạp nào đủ. `REJECTED`: mọi thất bại chắc chắn khác, kể cả lượt đang chờ bị dừng vì chương trình, tổ chức hoặc license ngừng nhận tích điểm. `CANCELLED`: bạn đã hoàn tác nó khi nó đang chờ. |

## credits.earn.awaiting_budget

[Ngân sách phát hành](/vi/concepts/issuance-budget/) không đủ cho lượt tích điểm này, nên thay vì từ chối, OctaP giữ nó lại: chưa dùng ngân sách và chưa cộng điểm. Khách thấy số điểm này ở trạng thái đang chờ. Khi một lần nạp thêm đủ, nó được gửi như bình thường, lượt cũ trước, rồi tới `credits.earn.confirmed`. Nếu sau 72 giờ không có lần nạp nào đủ, sẽ có `credits.earn.failed` với `BUDGET_EXHAUSTED`. Gửi lại cùng key sẽ nhận lại lượt đang chờ; để hủy nó (đơn hàng bị hủy), [hoàn tác nó](/vi/guides/earn-and-reverse-points/): không trừ gì và nó thất bại với `CANCELLED`.

Event được gửi khi một lượt được nhận theo cách đó, và khi chain từ chối một lượt đã nhận vì shard ngân sách của nó cạn. Số điểm là số đã tính lúc nhận.

| Trường | Kiểu | Mô tả |
| --- | --- | --- |
| `transactionId` | `string` | |
| `organizationEndUserId` | `string` | |
| `purchaseAmount` | `number \| null` | |
| `estimatedPoints` | `number` | Số điểm sẽ cộng khi được gửi |
| `awaitingUntil` | `string` | Thời điểm thất bại nếu không nạp thêm: 72 giờ sau khi nhận |

## credits.redemption.confirmed

Có cùng các trường với `credits.earn.confirmed`, trong đó `pointsAmount` là số điểm bị trừ. Khi khách nhận voucher trả phí, event có thêm `voucher`:

| Trường | Kiểu | Mô tả |
| --- | --- | --- |
| `voucher.voucherOwnershipId` | `string` | Voucher mà lần trừ điểm này mua, giờ đã `AVAILABLE` |
| `voucher.expiresAt` | `string \| null` | Hạn dùng cuối cùng, tính từ lúc chain phát voucher. `expiresAt` trong response lúc nhận voucher chỉ là tạm tính. |

## credits.reversed

Được ghi nhận ở OctaP ngay lập tức. Nếu giao dịch gốc đã được xác nhận trên chain, lần hoàn cũng được ghi lên chain sau đó, và không có event riêng cho việc này.

| Trường | Kiểu | Mô tả |
| --- | --- | --- |
| `reversalTransactionId` | `string` | |
| `reversedTransactionId` | `string` | |
| `organizationEndUserId` | `string` | |
| `pointsAmount` | `number` | |
| `newBalance` | `number` | |

## voucher.granted

Khách hàng đã có voucher. Voucher trả phí được báo qua `credits.redemption.confirmed`.

| Trường | Kiểu | Mô tả |
| --- | --- | --- |
| `voucherOwnershipId` | `string` | |
| `voucherId` | `string` | |
| `organizationEndUserId` | `string` | |
| `serialCode` | `string` | |
| `status` | `string` | `AVAILABLE` |
| `expiresAt` | `string \| null` | Hạn dùng cuối cùng của khách này, tính từ lúc chain phát voucher. `expiresAt` trong response lúc tặng chỉ là tạm tính. `null` là không hết hạn. |
| `blockchainDigest` | `string` | |
| `reissuedFromOwnershipId` | `string` | Chỉ có khi cấp lại (`reissueVoucher`): voucher đã dùng mà voucher này thay thế. |

## voucher.redeemed

Hãy trao quyền lợi khi nhận event này. Event này không làm thay đổi điểm. Voucher trả phí đã có `credits.redemption.confirmed` cho số điểm khách trả.

| Trường | Kiểu | Mô tả |
| --- | --- | --- |
| `voucherOwnershipId` | `string` | |
| `voucherId` | `string` | |
| `organizationEndUserId` | `string` | |
| `serialCode` | `string` | |
| `status` | `string` | `REDEEMED` |
| `redeemedAt` | `string` | |
| `voucherTitle` | `string` | |
| `discountType` | `string \| null` | |
| `discountValue` | `string \| null` | |
| `blockchainDigest` | `string` | Giao dịch do khách hàng ký. Mọi voucher dùng với cùng một chữ ký có chung giá trị này |
| `orderReference` | `string \| null` | `orderReference` đã gửi cùng `prepareVoucherUse`, hoặc null |

Nhiều voucher dùng với một chữ ký sẽ gửi mỗi voucher một event, có chung `blockchainDigest` và `orderReference`. Hãy chờ đủ mọi voucher của đơn hàng rồi mới trao ưu đãi.

## activity.unrecognised

Tài khoản của khách đã tiêu điểm, nhận hoặc dùng voucher bằng một giao dịch OctaP không chuẩn bị. Chỉ khóa của chính khách mới ký được, nên đã có ai đó khiến khách ký ở ngoài trang thanh toán của bạn. OctaP ghi lại, trừ khỏi số dư đúng như chain đã trừ, rồi tự trả lại phần đã bị lấy: số điểm, hoặc một bản voucher mới. Đừng trao ưu đãi cho giao dịch này. Owner của bạn và System Admin của OctaP cũng được báo.

| Trường | Kiểu | Mô tả |
| --- | --- | --- |
| `unrecognisedActivityId` | `string` | |
| `kind` | `'SPEND' \| 'CLAIM' \| 'USE'` | |
| `organizationEndUserId` | `string` | |
| `pointsAmount` | `number` | Số điểm bị lấy; `0` với `USE` |
| `voucherOwnershipId` | `string \| null` | Bản voucher đã bị dùng (`USE`) |
| `digest` | `string` | Giao dịch đã làm việc đó |
| `sender` | `string` | Địa chỉ đã ký: của chính khách |
| `gasOwner` | `string \| null` | Địa chỉ đã trả phí giao dịch: bên đã gửi nó. Null nếu không đọc được |

## voucher.member_expired

Voucher của một khách đã tới hạn dùng của riêng nó (`expiresAt`) mà chưa dùng. Voucher chuyển sang `EXPIRED` và không dùng được nữa. Event này đến một lần, trong khoảng một phút sau hạn, hoặc sớm hơn nếu voucher được đọc trước.

| Trường | Kiểu | Mô tả |
| --- | --- | --- |
| `voucherOwnershipId` | `string` | |
| `voucherId` | `string` | |
| `organizationEndUserId` | `string` | |
| `serialCode` | `string` | |
| `status` | `string` | `EXPIRED` |
| `expiresAt` | `string \| null` | Hạn đã qua |

## voucher.member_expiring

Lời nhắc: voucher của một khách chưa dùng và sẽ hết hạn trong 3 ngày. Event này đến một lần cho mỗi voucher. Nếu tới `expiresAt` vẫn chưa dùng, `voucher.member_expired` sẽ đến sau.

| Trường | Kiểu | Mô tả |
| --- | --- | --- |
| `voucherOwnershipId` | `string` | |
| `voucherId` | `string` | |
| `organizationEndUserId` | `string` | |
| `serialCode` | `string` | |
| `expiresAt` | `string` | Hạn sắp tới |

## credits.redemption.failed

Một lần tiêu điểm, khi thanh toán hoặc khi nhận voucher trả phí, sẽ không bao giờ được xác nhận. Điểm tạm giữ đã được trả lại nên khách tiêu lại được, và không có điểm nào bị trừ. Voucher của lần nhận trả phí đó được trả về kho.

| Trường | Kiểu | Mô tả |
| --- | --- | --- |
| `transactionId` | `string` | |
| `organizationEndUserId` | `string` | |
| `pointsAmount` | `number` | Số điểm đã giữ, nay trở lại số dư |
| `failureCode` | `'REJECTED' \| 'NOT_SIGNED'` | `REJECTED`: chain từ chối giao dịch khách đã ký. `NOT_SIGNED`: khách không ký, và thời gian giữ đã hết. |

## member.created

Một khách tham gia chương trình của bạn lần đầu, bằng cách đăng nhập. Đăng nhập lại không gửi gì.

| Trường | Kiểu | Mô tả |
| --- | --- | --- |
| `organizationEndUserId` | `string` | |
| `phoneShared` | `boolean` | Khách có đồng ý chia sẻ số điện thoại với bạn khi tham gia không |
| `joinedAt` | `string` | |

## membership.level.changed

Hạng thành viên của một khách thay đổi. Event này đến một lần cho mỗi thay đổi, không bao giờ gửi khi lần kiểm tra giữ nguyên hạng, và không gửi khi hạng đang tắt. Dùng nó để chúc mừng khách hoặc cập nhật hệ thống của bạn.

| Trường | Kiểu | Mô tả |
| --- | --- | --- |
| `organizationEndUserId` | `string` | |
| `from` | `{ id, name, multiplierBps } \| null` | Hạng trước đó; `null` nếu không có |
| `to` | `{ id, name, multiplierBps } \| null` | Hạng hiện tại; `null` nếu không có |
| `direction` | `'UP' \| 'DOWN'` | Theo thứ tự các hạng của bạn |
| `cause` | `string` | `MOVED_UP` hoặc `MOVED_DOWN` theo quy tắc của OctaP, `SET_BY_OWNER` hoặc `SET_BY_SERVER` khi được đặt trực tiếp, `LEVEL_REMOVED` khi Owner xoá hạng của khách |
| `reversedTransactionId` | `string \| null` | Lần tích điểm bị hoàn, khi việc hoàn điểm làm hạng giảm |

## membership.settings.changed

Owner lưu cài đặt hạng thành viên. Mỗi khách bị chuyển hạng sẽ nhận `membership.level.changed` riêng: ngay lập tức nếu hạng bị xoá, và sau khi OctaP kiểm tra lại nếu quy tắc thay đổi.

| Trường | Kiểu | Mô tả |
| --- | --- | --- |
| `mode` | `'OFF' \| 'OCTAP' \| 'OWN_CODE'` | |
| `rule` | `string \| null` | |
| `downgrade` | `string` | |
| `levels` | `{ id, name, target, multiplierBps }[]` | Thấp nhất trước |
| `removedLevelIds` | `string[]` | Các hạng bị xoá trong lần lưu này |

## budget.low

[Ngân sách phát hành](/vi/concepts/issuance-budget/) của bạn sắp cạn. Hãy [nạp thêm ngân sách](/vi/concepts/issuance-budget/) trước khi các lượt tích điểm phải chờ ngân sách. Owner chọn khi nào event được gửi (Settings, Program, Budget alerts): tối đa năm mức phần trăm ngân sách đã dùng, mặc định 80 và 95, và một số ngày còn lại, mặc định 14. Mỗi mức phần trăm báo một lần mỗi lần vượt; một lần nạp đưa mức dùng xuống dưới thì nó báo lại được. Số ngày còn lại báo tối đa một lần mỗi ngày, tính theo tốc độ 30 ngày qua. Không gửi gì trước lượt tích điểm đầu tiên của chương trình.

| Trường | Kiểu | Mô tả |
| --- | --- | --- |
| `trigger` | `'USED_PERCENT' \| 'DAYS_LEFT'` | Loại cảnh báo |
| `threshold` | `number` | Mức phần trăm cao nhất của Owner đã dùng tới, 0 nếu chưa có (1–99) |
| `remaining` | `number` | Số điểm còn lại trên mọi shard |
| `capacity` | `number` | Ngân sách ban đầu cộng mọi lần nạp thêm đã áp dụng |
| `daysLeft` | `number \| null` | Ngân sách còn đủ bao nhiêu ngày theo tốc độ 30 ngày qua; `null` nếu không có lượt tích điểm nào trong thời gian đó |
| `daysLeftThreshold` | `number \| null` | Số ngày của Owner; `null` khi cảnh báo này tắt |
| `awaitingEarns` | `number` | Số lượt tích điểm [đang chờ ngân sách](#creditsearnawaiting_budget) |
| `awaitingPoints` | `number` | Số điểm của chúng |

## budget.issuance_unusual

Điểm được phát theo cách Owner muốn được báo: nhiều hơn mức một ngày của Owner kể từ nửa đêm theo múi giờ của tổ chức (`DAILY_ABOVE`), hoặc không phát điểm nào trong số giờ yên lặng của Owner (`NO_EARNS`). Cả hai đều tắt cho tới khi Owner đặt. Một ngày phát nhiều bất thường có thể là API key bị lộ hoặc tích hợp bị lỗi; một khoảng yên lặng có thể là cửa hàng đã ngừng gửi lượt tích điểm.

| Trường | Kiểu | Mô tả |
| --- | --- | --- |
| `trigger` | `'DAILY_ABOVE' \| 'NO_EARNS'` | |
| `points` | `number` | Số điểm đã phát hôm nay; `0` với `NO_EARNS` |
| `threshold` | `number` | Số điểm một ngày, hoặc số giờ yên lặng, của Owner |
| `date` | `string` | Ngày của tổ chức, `YYYY-MM-DD` |
| `lastEarnAt` | `string \| null` | Thời điểm nhận lượt tích điểm gần nhất |

## points.expiring

Lời nhắc cho khách của bạn: một phần điểm của họ sắp hết hạn. Event tới khi số điểm lần đầu nằm trong vòng 30 ngày trước hạn (`daysBefore: 30`), rồi trong vòng 7 ngày (`7`). Điểm lần đầu thấy đã trong vòng 7 ngày chỉ nhận lời nhắc 7 ngày, và cùng số điểm không bao giờ nhận cùng một mốc hai lần. Dùng nó để báo cho khách, ví dụ qua email.

| Trường | Kiểu | Mô tả |
| --- | --- | --- |
| `organizationEndUserId` | `string` | |
| `points` | `number` | Số điểm của họ vừa tới mốc này |
| `expiresAt` | `string` | Thời điểm phần điểm đầu tiên trong đó hết hạn |
| `daysBefore` | `30 \| 7` | |

## license.usage_threshold

Số giao dịch của tổ chức bạn trong tháng license này (tích điểm, đổi điểm khi thanh toán và nhận voucher trả phí) đã chạm 80% hoặc 100% mức license cho phép. Quá 100%, OctaP vẫn nhận tiếp tới 110%, sau đó mỗi giao dịch bị từ chối với 402 `LICENSE_LIMIT_REACHED` cho tới khi tháng license mới bắt đầu ở `periodEnd`. Nâng gói license để tăng hạn mức.

Với `limit: 'assistantTokensMonthly'`, đây là token AI của Assistant trên console: tới 100%, câu hỏi mới bị từ chối với 402 cho tới `periodEnd`.

| Trường | Kiểu | Mô tả |
| --- | --- | --- |
| `limit` | `'transactionsMonthly' \| 'assistantTokensMonthly'` | Hạn mức được nói tới |
| `threshold` | `80 \| 100` | Mốc phần trăm đã chạm |
| `used` | `number` | Số giao dịch (hoặc token AI) đã đếm trong tháng license, tính cả lần này |
| `allowed` | `number` | Hạn mức mỗi tháng của license |
| `periodStart` | `string` | Lúc tháng license này bắt đầu |
| `periodEnd` | `string` | Lúc tháng kết thúc và bộ đếm bắt đầu lại |

## license.expiry_notice

License của tổ chức bạn vừa tới một mốc sắp hết hạn. Hãy gia hạn trước `graceEndsAt`.

| `stage` | Khi nào | Những gì vẫn chạy |
| --- | --- | --- |
| `DAYS_30`, `DAYS_7`, `DAYS_1` | 30, 7 hoặc 1 ngày trước `endsAt`. Mốc nhắc dài hơn chính license thì được bỏ qua (trial 14 ngày chỉ nhận `DAYS_7` và `DAYS_1`) | Mọi thứ |
| `GRACE` | Đã qua `endsAt` | Mọi thứ, thêm 7 ngày |
| `EXPIRED` | Đã qua `graceEndsAt` | Mọi thứ trừ giao dịch mới: tích điểm, đổi điểm khi thanh toán và nhận voucher trả phí trả 402 `LICENSE_EXPIRED`. Xác nhận giao dịch, hoàn điểm, số dư và voucher khách đang có vẫn chạy |

Mỗi mốc gửi một lần. License đã được gia hạn thì không gửi gì thêm, trừ khi license kế tiếp thiếu một số tính năng của nó: khi đó các mốc nhắc 30, 7 và 1 ngày vẫn được gửi, kèm `featuresLost`, nhưng không bao giờ có `GRACE` hay `EXPIRED`, vì license kế tiếp bắt đầu đúng hạn. Nếu nhiều mốc trôi qua mà không ai kiểm tra, chỉ mốc hiện tại được gửi. Gia hạn được tính tiếp từ `endsAt`, nên gia hạn sớm không mất ngày nào.

| Trường | Kiểu | Mô tả |
| --- | --- | --- |
| `licenseId` | `string` | |
| `stage` | `'DAYS_30' \| 'DAYS_7' \| 'DAYS_1' \| 'GRACE' \| 'EXPIRED'` | |
| `tier` | `string` | `TRIAL`, `STARTER`, `GROWTH` hoặc `ENTERPRISE` |
| `planName` | `string` | |
| `endsAt` | `string` | |
| `graceEndsAt` | `string` | Lúc giao dịch mới bị dừng |
| `daysLeft` | `number` | Số ngày tròn tới `endsAt`, bằng 0 khi đã qua |
| `featuresLost` | `string[]` | Các tính năng của license này mà license kế tiếp không có: chúng dừng khi license kế tiếp bắt đầu. `[]` khi chưa có license kế tiếp |
| `nextPlanName` | `string | null` | Gói của license kế tiếp, hoặc `null` khi chưa có |

## Thay đổi chương trình và ngân sách

Điều khoản chương trình do bạn chọn, và Owner thực hiện từng thay đổi trong console. Chỉ việc thiết lập chương trình phải chờ System Admin của OctaP duyệt. Nạp thêm ngân sách trong mức trần, đổi tỷ lệ tích điểm hoặc đổi luật đều áp dụng mà không cần duyệt. Một worker đưa từng thay đổi lên chain, và các event này cho biết thay đổi đó kết thúc thế nào. Đổi mức trần ngân sách không có giao dịch trên chain, nên không gửi event nào trong số này.

| Event | Gửi khi | Trường |
| --- | --- | --- |
| `program.provisioned` | Chương trình đã chạy, có thể bắt đầu tích điểm | `changeRequestId`, `earnBps`, `pointValueVnd`, `expiryMonths` (null: không hết hạn, hoặc đặt theo ngày), `expiryDays` (chỉ khi chương trình đặt theo ngày), `initialBudget` |
| `program.provision.failed` | Chương trình không được thiết lập | `changeRequestId`, `outcome`, `reason` |
| `program.earn_rate.changed` | Các lần tích điểm mới dùng tỷ lệ mới | `changeRequestId`, `earnBps`, `previousEarnBps`, `policyVersion` |
| `program.earn_rate.failed` | Tỷ lệ không được đổi | `changeRequestId`, `earnBps`, `outcome`, `reason` |
| `budget.topped_up` | Đã cộng `amount` điểm vào ngân sách phát hành | `changeRequestId`, `amount` |
| `budget.top_up.failed` | Lần nạp thêm không được áp dụng | `changeRequestId`, `amount`, `outcome`, `reason` |
| `program.rules.scheduled` | Owner đã báo trước một thay đổi khiến thành viên nhận ít hơn; thay đổi áp dụng lúc `effectiveAt`, sau thời gian báo trước của chương trình (30–90 ngày) | `rules`: toàn bộ phiên bản quy định sau thay đổi (`version`, `change`, `earnBps`, `pointValueVnd`, `expiryMonths`, `expiryDays`, `noticeDays`, `announcedAt`, `effectiveAt`, `favourable`) |
| `program.rules.changed` | Một phiên bản quy định đã có hiệu lực: ngay lập tức với thay đổi có lợi cho thành viên, đúng ngày với thay đổi đã báo trước | `rules`, như trên |
| `program.rules.failed` | Không đưa được thay đổi % hoàn điểm hoặc hạn điểm lên chain | `version`, `change`, `outcome`, `reason` |

`outcome` là `FAILED` khi chưa có gì lên chain, nên Owner có thể yêu cầu lại. Là `UNKNOWN` khi thay đổi có thể đã lên chain: OctaP không bao giờ thử lại, người vận hành của OctaP kiểm tra chain, và không thay đổi cùng loại nào được nhận cho đến lúc đó. `changeRequestId` chỉ null với thay đổi làm từ trước khi request có trường này, hoặc thay đổi do worker áp dụng đúng ngày.

Dùng `program.rules.scheduled` để báo trước cho khách hàng, ví dụ "Từ 9/1/2027, 1 điểm = 5 ₫". `GET /v1/credits/program/rules` (`getProgramRules()` trong `@octap/sdk`) trả về các phiên bản này bất cứ lúc nào.

## license.activated, license.renewed và license.upgraded

Một chuyển khoản đã trả cho một đơn license của bạn. `license.renewed` khi license mới nối tiếp license đang còn hiệu lực (còn hạn hoặc đang trong thời gian gia hạn thêm): nó bắt đầu từ `endsAt` của license đó nên không mất ngày nào. `license.activated` khi không có license nào đang hiệu lực: nó bắt đầu từ lúc tiền về. `license.upgraded` khi gói mua có hạng cao hơn license đang chạy: nó bắt đầu ngay, và phần còn lại của license cũ (cùng license gia hạn đang chờ, nếu có) được cộng thêm thành `bonusDays` của gói mới.

| Trường | Kiểu | Mô tả |
| --- | --- | --- |
| `licenseId` | `string` | License mà lần thanh toán cấp |
| `orderId` | `string` | |
| `paymentCode` | `string` | Mã `OCTAP…` trong nội dung chuyển khoản |
| `tier` | `string` | |
| `planName` | `string` | |
| `termMonths` | `number` | |
| `amountVnd` | `number` | Số tiền của đơn |
| `overpaidVnd` | `number` | Phần chuyển dư, sẽ được hoàn; `0` khi đúng số |
| `startsAt` | `string` | |
| `endsAt` | `string` | |
| `bonusDays` | `number` | `license.upgraded`: số ngày được cộng cho phần còn lại của các license bị thay; `0` với hai sự kiện kia |

## license.payment_needs_attention

Một chuyển khoản mang mã của một đơn của bạn nhưng không trả được đơn đó, nên không có license nào được cấp. OctaP xem xét và liên hệ bạn; không mất tiền.

| Trường | Kiểu | Mô tả |
| --- | --- | --- |
| `transferId` | `string` | |
| `orderId` | `string` | |
| `paymentCode` | `string` | |
| `reason` | `'UNDERPAID' \| 'ORDER_EXPIRED' \| 'ORDER_CANCELED' \| 'ORDER_ALREADY_PAID'` | Thiếu tiền; đơn đã quá 24 giờ; đơn đã huỷ; hoặc đơn đã được trả |
| `receivedVnd` | `number` | |
| `expectedVnd` | `number` | Số tiền của đơn |
## Event tạm ngưng tổ chức

OctaP có thể tạm ngưng một tổ chức: license chưa trả, vi phạm quy định, nghi gian lận, sự cố bảo mật hoặc yêu cầu pháp lý. Thường OctaP báo trước, 7 ngày nếu không nói khác; chỉ tạm ngưng ngay với nghi gian lận, sự cố bảo mật hoặc yêu cầu pháp lý. Trong lúc tạm ngưng, API key của bạn trả 403 với `code: ORGANIZATION_SUSPENDED`, và khách hàng không tích hay đổi điểm với bạn được. Webhook vẫn gửi.

| Event | Gửi khi |
| --- | --- |
| `organization.suspension_scheduled` | OctaP sẽ tạm ngưng tổ chức của bạn lúc `effectiveAt`. Đến lúc đó mọi thứ vẫn chạy |
| `organization.suspension_cancelled` | Việc tạm ngưng đã lên lịch sẽ không xảy ra |
| `organization.suspended` | Tổ chức của bạn đã bị tạm ngưng, ngay hoặc khi hết thời gian báo trước |
| `organization.reinstated` | Việc tạm ngưng đã được gỡ: key của bạn chạy lại |

| Trường | Kiểu | Mô tả |
| --- | --- | --- |
| `changeRequestId` | `string` | Mọi event |
| `effectiveAt` | `string` | `organization.suspension_scheduled`: lúc có hiệu lực |
| `suspendedAt` | `string` | `organization.suspended` |
| `notice` | `string \| null` | Lên lịch và tạm ngưng: lời OctaP viết cho đội của bạn, hoặc null |
| `contactEmail` | `string \| null` | Lên lịch và tạm ngưng: nơi viết cho OctaP nếu bạn nghĩ đây là nhầm lẫn |

## Event vòng đời voucher

`voucher.created`, `voucher.submitted`, `voucher.returned`, `voucher.activated`, `voucher.publish.failed`, `voucher.paused`, `voucher.archived` và `voucher.expired` giúp danh mục của bạn khớp với OctaP. Mỗi event được đưa vào hàng đợi trong cùng transaction cơ sở dữ liệu với thay đổi mà nó báo. Mỗi event mang voucher đúng như ngay sau thay đổi đó:

| Trường | Kiểu | Mô tả |
| --- | --- | --- |
| `voucherId` | `string` | |
| `code` | `string` | |
| `title` | `string` | |
| `batchId` | `string \| null` | Lô đã tạo ra nó, hoặc lô gần nhất đã nhập nó |
| `status` | `string` | `DRAFT`, `PENDING_APPROVAL`, `ACTIVE`, `PAUSED`, `ARCHIVED`, … |
| `publishStatus` | `string` | `NOT_PUBLISHED`, `PUBLISHING`, `PUBLISHED` hoặc `FAILED` |
| `suiTermsId` | `string \| null` | Điều khoản trên chain, khi đã phát hành |
| `createdBy` | `{ type: 'USER' \| 'API_CREDENTIAL'; id: string } \| null` | |
| `activatedBy` | `{ type: 'USER' \| 'API_CREDENTIAL'; id: string } \| null` | Người đã kích hoạt nó, hoặc Owner đã duyệt nó |
| `activatedAt` | `string \| null` | |
| `updatedAt` | `string` | |

| Event | Gửi khi |
| --- | --- |
| `voucher.created` | Một voucher được tạo riêng lẻ hoặc theo lô, hoặc một code đã lưu trữ được nhập lại. Tạo với `ACTIVE` thì sau đó có `voucher.submitted`, hoặc `voucher.activated` khi đã phát hành. |
| `voucher.submitted` | Một lần kích hoạt đang chờ Owner, vì tổ chức của bạn yêu cầu duyệt. Có thêm `approvalRequestId` và `submittedBy`. |
| `voucher.returned` | Một lần gửi duyệt bị từ chối hoặc rút lại, voucher quay về `DRAFT`. Có thêm `approvalRequestId`, `outcome` (`REJECTED` hoặc `WITHDRAWN`), `reason` và `reviewedById`. |
| `voucher.activated` | Voucher đã `ACTIVE` và khách hàng nhận được: chain đã xác nhận điều khoản, hoặc voucher đang tạm dừng được mở lại. Hãy bắt đầu bán khi nhận event này, đừng dựa vào response của lệnh kích hoạt. |
| `voucher.publish.failed` | Điều khoản không lên được chain. Sửa voucher rồi kích hoạt lại. |
| `voucher.paused` | Owner hoặc một API key đã tạm dừng nó. Khách không nhận được nữa. |
| `voucher.archived` | Lô của nó bị lưu trữ trước khi lên chain. Voucher không dùng được nữa. |
| `voucher.expired` | Thời hạn nhận (`expiresAt`) đã hết khi voucher đang chạy, tạm dừng hoặc hết số lượng, hoặc Owner đã kết thúc sớm: khi đó `endedEarly` cho biết lúc nào và ai (`{ endedAt, endedBy }`), còn không thì là `null`. Voucher chuyển sang `EXPIRED`: không ai nhận được nữa, và không tạm dừng hay mở lại được. Voucher khách đã nhận vẫn giữ hạn dùng riêng (`voucher.member_expired`); khi kết thúc sớm, các bản đổi bằng điểm chưa dùng có thể được hoàn điểm, mỗi bản có `credits.reversed` riêng. |

Việc duyệt không có event riêng: voucher bắt đầu được phát hành, sau đó là `voucher.activated` hoặc `voucher.publish.failed`. Voucher bị tạm dừng trong lúc phát hành vẫn tạm dừng sau khi phát hành xong, nên chỉ gửi `voucher.activated` khi được mở lại. Hết số lượng không gửi event. Event hết hạn đến trong khoảng một phút sau hạn.
