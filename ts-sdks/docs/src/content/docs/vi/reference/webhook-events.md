---
title: Webhook events
description: Mọi event mà OctaP gửi, và dữ liệu đi kèm từng event.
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

`id` không đổi qua các lần retry và replay, và giống nhau ở mọi endpoint, nên hãy khử trùng lặp theo nó. Delivery có thể đến không theo thứ tự: hãy so `sequence` (hoặc `occurredAt`) khi thứ tự quan trọng, ví dụ hai lần đổi hạng của cùng một khách.

Endpoint nhận mọi loại event trừ khi Owner đã chọn một số loại. Để đọc event receiver đã bỏ lỡ, xem [Bắt kịp sau khi receiver ngừng chạy](/vi/guides/receive-webhooks/#bắt-kịp-sau-khi-receiver-ngừng-chạy).

| Event | Gửi khi | Cách gửi |
| --- | --- | --- |
| [`credits.earned`](#creditsearned) | Lệnh earn được nhận và vẫn đang chờ | Xếp hàng cùng lệnh earn |
| [`credits.earn.confirmed`](#creditsearnconfirmed) | Chain xác nhận lệnh earn | Xếp hàng đúng một lần cho mỗi giao dịch |
| [`credits.earn.failed`](#creditsearnfailed) | Lệnh earn đã nhận chắc chắn thất bại | Xếp hàng cùng lúc ghi nhận thất bại |
| [`credits.redemption.confirmed`](#creditsredemptionconfirmed) | Chain xác nhận lệnh tiêu, cho thanh toán hoặc voucher trả phí | Xếp hàng đúng một lần cho mỗi giao dịch |
| [`credits.reversed`](#creditsreversed) | Lệnh earn hoặc redeem đã xác nhận bị đảo | Xếp hàng cùng lệnh đảo |
| [`credits.redemption.failed`](#creditsredemptionfailed) | Lệnh tiêu điểm sẽ không bao giờ được xác nhận, và điểm đã được trả lại | Xếp hàng cùng lúc nhả giữ |
| [`member.created`](#membercreated) | Một khách tham gia chương trình của bạn lần đầu | Xếp hàng cùng lần đăng nhập, mỗi khách một lần |
| [`membership.level.changed`](#membershiplevelchanged) | Hạng thành viên của một khách thay đổi | Xếp hàng cùng thay đổi, mỗi thay đổi một lần |
| [`membership.settings.changed`](#membershipsettingschanged) | Owner lưu cài đặt hạng thành viên | Xếp hàng cùng lần lưu |
| [`voucher.member_expiring`](#vouchermember_expiring) | Voucher chưa dùng của một khách sẽ hết hạn trong 3 ngày | Kiểm tra mỗi phút, mỗi voucher một lần |
| [`voucher.granted`](#vouchergranted) | Chain ghi nhận voucher được tặng, claim miễn phí hoặc reissue | Xếp hàng đúng một lần cho mỗi voucher |
| [`voucher.redeemed`](#voucherredeemed) | Khách hàng đã ký và chain đánh dấu voucher đã dùng | Xếp hàng đúng một lần cho mỗi voucher |
| [`activity.unrecognised`](#activityunrecognised) | Tài khoản của khách tiêu điểm, nhận hoặc dùng voucher bằng một giao dịch OctaP không chuẩn bị | Xếp hàng khi chain ghi nhận, một lần cho mỗi event của giao dịch |
| [`budget.low`](#budgetlow) | Ngân sách phát hành vượt mức đã dùng 80% hoặc 95% | Kiểm tra vài phút một lần, mỗi lần vượt gửi một event |
| [`license.usage_threshold`](#licenseusage_threshold) | Số giao dịch trong tháng license chạm 80% hoặc 100% hạn mức của license | Xếp hàng cùng giao dịch, mỗi mốc một lần mỗi tháng license |
| [`license.expiry_notice`](#licenseexpiry_notice) | License còn 30, 7 hoặc 1 ngày là hết hạn, vào thời gian ân hạn, hoặc đã hết hạn | Kiểm tra 15 phút một lần, mỗi mốc gửi một lần |
| [`program.provisioned` và các thay đổi chương trình, ngân sách khác](#thay-đổi-chương-trình-và-ngân-sách) | Một thay đổi Owner yêu cầu và OctaP đã duyệt được áp dụng, hoặc không | Xếp hàng khi worker xử lý xong |
| [`license.activated`, `license.renewed`, `license.upgraded`](#licenseactivated-licenserenewed-và-licenseupgraded) | Chuyển khoản của bạn đã trả cho một đơn license | Xếp hàng cùng lần thanh toán, mỗi đơn một lần |
| [`license.payment_needs_attention`](#licensepayment_needs_attention) | Một chuyển khoản cho đơn của bạn không trả được đơn đó | Xếp hàng cùng chuyển khoản |
| [`organization.suspension_scheduled` và các event tạm ngưng khác](#event-tạm-ngưng-tổ-chức) | OctaP lên lịch, huỷ, áp dụng hoặc gỡ việc tạm ngưng tổ chức của bạn | Xếp hàng cùng thay đổi |
| [`voucher.created` và các event voucher khác](#event-vòng-đời-voucher) | Voucher được tạo, gửi duyệt, trả về, activate, publish thất bại, tạm dừng hoặc archive | Xếp hàng cùng thay đổi |

Event đã xếp hàng vẫn có thể được retry, nên phía nhận có thể thấy cùng `id` nhiều lần.

## credits.earned

Lệnh earn đang trên đường lên chain. Hãy chờ `credits.earn.confirmed` trước khi coi điểm là tiêu được.

| Field | Kiểu | Mô tả |
| --- | --- | --- |
| `transactionId` | `string` | |
| `organizationEndUserId` | `string` | |
| `purchaseAmount` | `number` | |
| `estimatedPoints` | `number` | Số ước tính, không phải số được cộng |
| `newBalance` | `number` | Số dư đã xác nhận, chưa gồm lệnh earn này |
| `campaignId` | `string` | Chỉ có khi một campaign đã nhân điểm cho lệnh earn |
| `multiplierBps` | `number` | Tổng hệ số nhân, theo basis point: `10000` (1x) khi không có. Phần thêm của campaign và của hạng thành viên được cộng lại, tối đa 10x |
| `level` | `{ id, name, multiplierBps }` | Chỉ có khi hạng thành viên đã cho thêm điểm |

## credits.earn.confirmed

| Field | Kiểu | Mô tả |
| --- | --- | --- |
| `transactionId` | `string` | |
| `organizationEndUserId` | `string` | |
| `pointsAmount` | `number` | Số điểm thực sự được cộng on-chain |
| `newBalance` | `number` | Số dư đã xác nhận ngay sau giao dịch này |
| `blockchainDigest` | `string` | |

## credits.earn.failed

Khoản giữ đã được giải phóng và không có gì được cộng. Key vẫn được tính là đã dùng, nên [thử lại cần key mới](/vi/guides/earn-and-reverse-points/).

| Field | Kiểu | Mô tả |
| --- | --- | --- |
| `transactionId` | `string` | |
| `organizationEndUserId` | `string` | |
| `purchaseAmount` | `number \| null` | Chỉ `null` với giao dịch cũ |
| `estimatedPoints` | `number` | Số ước tính đã giữ |
| `failureCode` | `'BUDGET_EXHAUSTED' \| 'REJECTED'` | `BUDGET_EXHAUSTED`: [yêu cầu top-up](/vi/concepts/issuance-budget/), rồi thử lại. `REJECTED`: mọi thất bại chắc chắn khác. |

## credits.redemption.confirmed

Có cùng các field với `credits.earn.confirmed`, trong đó `pointsAmount` là số điểm bị trừ. Claim voucher trả phí có thêm `voucher`:

| Field | Kiểu | Mô tả |
| --- | --- | --- |
| `voucher.voucherOwnershipId` | `string` | Voucher mà lần trừ điểm này mua, giờ đã `AVAILABLE` |
| `voucher.expiresAt` | `string \| null` | Hạn dùng cuối cùng, tính từ lúc chain phát voucher. `expiresAt` trong response của claim chỉ là tạm. |

## credits.reversed

Được xử lý trong sổ cái ngay lập tức. Giao dịch gốc đã xác nhận trên chain cũng được phản ánh on-chain sau đó, và không gửi thêm event riêng.

| Field | Kiểu | Mô tả |
| --- | --- | --- |
| `reversalTransactionId` | `string` | |
| `reversedTransactionId` | `string` | |
| `organizationEndUserId` | `string` | |
| `pointsAmount` | `number` | |
| `newBalance` | `number` | |

## voucher.granted

Khách hàng đã giữ voucher. Claim trả phí báo qua `credits.redemption.confirmed`.

| Field | Kiểu | Mô tả |
| --- | --- | --- |
| `voucherOwnershipId` | `string` | |
| `voucherId` | `string` | |
| `organizationEndUserId` | `string` | |
| `serialCode` | `string` | |
| `status` | `string` | `AVAILABLE` |
| `expiresAt` | `string \| null` | Hạn dùng cuối cùng của khách này, tính từ lúc chain phát voucher. `expiresAt` trong response của grant chỉ là tạm. `null` là không hết hạn. |
| `blockchainDigest` | `string` | |
| `reissuedFromOwnershipId` | `string` | Chỉ có khi reissue (`reissueVoucher`): voucher đã dùng mà voucher này trả lại. |

## voucher.redeemed

Hãy giao quyền lợi khi nhận sự kiện này. Không có điểm nào thay đổi ở đây. Claim trả phí đã gửi `credits.redemption.confirmed` cho chi phí của nó.

| Field | Kiểu | Mô tả |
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

Tài khoản của khách đã tiêu điểm, nhận hoặc dùng voucher bằng một giao dịch OctaP không chuẩn bị. Chỉ khoá của chính khách mới ký được, nên đã có ai đó khiến khách ký ngoài trang thanh toán của bạn. OctaP ghi lại, trừ khỏi số dư đúng như chain đã trừ, rồi tự trả lại phần đã bị lấy: số điểm, hoặc một bản voucher mới. Đừng trao ưu đãi cho giao dịch này. Owner của bạn và System Admin của OctaP cũng được báo.

| Field | Kiểu | Mô tả |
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

| Field | Type | Description |
| --- | --- | --- |
| `voucherOwnershipId` | `string` | |
| `voucherId` | `string` | |
| `organizationEndUserId` | `string` | |
| `serialCode` | `string` | |
| `status` | `string` | `EXPIRED` |
| `expiresAt` | `string \| null` | Hạn đã qua |

## voucher.member_expiring

Lời nhắc: voucher của một khách chưa dùng và sẽ hết hạn trong 3 ngày. Event này đến một lần cho mỗi voucher. Nếu tới `expiresAt` vẫn chưa dùng, `voucher.member_expired` sẽ đến sau.

| Field | Kiểu | Mô tả |
| --- | --- | --- |
| `voucherOwnershipId` | `string` | |
| `voucherId` | `string` | |
| `organizationEndUserId` | `string` | |
| `serialCode` | `string` | |
| `expiresAt` | `string` | Hạn sắp tới |

## credits.redemption.failed

Một lệnh tiêu điểm, khi thanh toán hoặc khi claim voucher trả phí, sẽ không bao giờ được xác nhận. Điểm giữ đã được nhả, nên khách tiêu lại được, và không có điểm nào bị trừ. Voucher của lần claim trả phí được trả về kho.

| Field | Kiểu | Mô tả |
| --- | --- | --- |
| `transactionId` | `string` | |
| `organizationEndUserId` | `string` | |
| `pointsAmount` | `number` | Số điểm đã giữ, nay trở lại số dư |
| `failureCode` | `'REJECTED' \| 'NOT_SIGNED'` | `REJECTED`: chain từ chối giao dịch khách đã ký. `NOT_SIGNED`: khách không ký, và thời gian giữ đã hết. |

## member.created

Một khách tham gia chương trình của bạn lần đầu, bằng cách đăng nhập. Đăng nhập lại không gửi gì.

| Field | Kiểu | Mô tả |
| --- | --- | --- |
| `organizationEndUserId` | `string` | |
| `phoneShared` | `boolean` | Khách có đồng ý chia sẻ số điện thoại với bạn khi tham gia không |
| `joinedAt` | `string` | |

## membership.level.changed

Hạng thành viên của một khách thay đổi. Event này đến một lần cho mỗi thay đổi, không bao giờ gửi khi lần kiểm tra giữ nguyên hạng, và không gửi khi hạng đang tắt. Dùng nó để chúc mừng khách hoặc cập nhật hệ thống của bạn.

| Field | Kiểu | Mô tả |
| --- | --- | --- |
| `organizationEndUserId` | `string` | |
| `from` | `{ id, name, multiplierBps } \| null` | Hạng trước đó; `null` nếu không có |
| `to` | `{ id, name, multiplierBps } \| null` | Hạng hiện tại; `null` nếu không có |
| `direction` | `'UP' \| 'DOWN'` | Theo thứ tự các hạng của bạn |
| `cause` | `string` | `MOVED_UP` hoặc `MOVED_DOWN` theo quy tắc của OctaP, `SET_BY_OWNER` hoặc `SET_BY_SERVER` khi được đặt trực tiếp, `LEVEL_REMOVED` khi Owner xoá hạng của khách |
| `reversedTransactionId` | `string \| null` | Lệnh earn bị hoàn, khi việc hoàn tiền làm hạng giảm |

## membership.settings.changed

Owner lưu cài đặt hạng thành viên. Mỗi khách bị chuyển hạng sẽ nhận `membership.level.changed` riêng: ngay lập tức nếu hạng bị xoá, và sau khi OctaP kiểm tra lại nếu quy tắc thay đổi.

| Field | Kiểu | Mô tả |
| --- | --- | --- |
| `mode` | `'OFF' \| 'OCTAP' \| 'OWN_CODE'` | |
| `rule` | `string \| null` | |
| `downgrade` | `string` | |
| `levels` | `{ id, name, target, multiplierBps }[]` | Thấp nhất trước |
| `removedLevelIds` | `string[]` | Các hạng bị xoá trong lần lưu này |

## budget.low

[Ngân sách phát hành](/vi/concepts/issuance-budget/) của bạn sắp cạn. Hãy [yêu cầu top-up](/vi/concepts/issuance-budget/) trước khi lệnh earn bắt đầu bị từ chối.

| Field | Kiểu | Mô tả |
| --- | --- | --- |
| `threshold` | `80 \| 95` | Mức phần trăm đã dùng vừa vượt |
| `remaining` | `number` | Số điểm còn lại trên mọi shard |
| `capacity` | `number` | Ngân sách ban đầu cộng mọi lần top-up đã áp dụng |


## license.usage_threshold

Số giao dịch của tổ chức bạn trong tháng license này (earn, đổi điểm tại POS và nhận voucher trả phí) đã chạm 80% hoặc 100% mức license cho phép. Quá 100% vẫn nhận tiếp tới 110%, sau đó mỗi giao dịch bị từ chối với 402 `LICENSE_LIMIT_REACHED` cho tới khi tháng license mới bắt đầu ở `periodEnd`. Nâng gói license để tăng hạn mức.

| Field | Kiểu | Mô tả |
| --- | --- | --- |
| `limit` | `'transactionsMonthly'` | Hạn mức được nói tới |
| `threshold` | `80 \| 100` | Mốc phần trăm đã chạm |
| `used` | `number` | Số giao dịch đã đếm trong tháng license, tính cả giao dịch này |
| `allowed` | `number` | Hạn mức mỗi tháng của license |
| `periodStart` | `string` | Lúc tháng license này bắt đầu |
| `periodEnd` | `string` | Lúc tháng kết thúc và bộ đếm bắt đầu lại |

## license.expiry_notice

License của tổ chức bạn vừa tới một mốc sắp hết hạn. Hãy gia hạn trước `graceEndsAt`.

| `stage` | Khi nào | Những gì vẫn chạy |
| --- | --- | --- |
| `DAYS_30`, `DAYS_7`, `DAYS_1` | 30, 7 hoặc 1 ngày trước `endsAt`. Mốc nhắc dài hơn chính license thì được bỏ qua (trial 14 ngày chỉ nhận `DAYS_7` và `DAYS_1`) | Mọi thứ |
| `GRACE` | Đã qua `endsAt` | Mọi thứ, thêm 7 ngày |
| `EXPIRED` | Đã qua `graceEndsAt` | Mọi thứ trừ giao dịch mới: earn, đổi điểm tại POS và nhận voucher trả phí trả 402 `LICENSE_EXPIRED`. Xác nhận giao dịch, hoàn điểm, số dư và voucher khách đang có vẫn chạy |

Mỗi mốc gửi một lần. License đã được gia hạn thì không gửi gì thêm, trừ khi license kế tiếp thiếu một số tính năng của nó: khi đó các mốc nhắc 30, 7 và 1 ngày vẫn được gửi, kèm `featuresLost`, nhưng không bao giờ có `GRACE` hay `EXPIRED`, vì license kế tiếp bắt đầu đúng hạn. Nếu nhiều mốc trôi qua mà không ai kiểm tra, chỉ mốc hiện tại được gửi. Gia hạn được tính tiếp từ `endsAt`, nên gia hạn sớm không mất ngày nào.

| Field | Kiểu | Mô tả |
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

Điều khoản chương trình do bạn chọn: Owner yêu cầu từng thay đổi trong console, System Admin của OctaP duyệt hoặc từ chối, và một worker áp dụng nó trên chain. Các event này cho biết một thay đổi đã duyệt kết thúc thế nào.

| Event | Gửi khi | Field |
| --- | --- | --- |
| `program.provisioned` | Chương trình đã chạy, có thể bắt đầu earn | `changeRequestId`, `earnBps`, `pointValueVnd`, `expiryMonths` (null: không hết hạn, hoặc đặt theo ngày), `expiryDays` (chỉ khi chương trình đặt theo ngày), `initialBudget` |
| `program.provision.failed` | Chương trình không được thiết lập | `changeRequestId`, `outcome`, `reason` |
| `program.earn_rate.changed` | Lệnh earn mới dùng tỷ lệ mới | `changeRequestId`, `earnBps`, `previousEarnBps`, `policyVersion` |
| `program.earn_rate.failed` | Tỷ lệ không được đổi | `changeRequestId`, `earnBps`, `outcome`, `reason` |
| `budget.topped_up` | Đã cộng `amount` điểm vào ngân sách phát hành | `changeRequestId`, `amount` |
| `budget.top_up.failed` | Top-up không được áp dụng | `changeRequestId`, `amount`, `outcome`, `reason` |
| `program.rules.scheduled` | Owner đã báo trước một thay đổi khiến hội viên nhận ít hơn; thay đổi áp dụng lúc `effectiveAt`, sau thời gian báo trước của chương trình (30–90 ngày) | `rules`: toàn bộ phiên bản quy định sau thay đổi (`version`, `change`, `earnBps`, `pointValueVnd`, `expiryMonths`, `expiryDays`, `noticeDays`, `announcedAt`, `effectiveAt`, `favourable`) |
| `program.rules.changed` | Một phiên bản quy định đã có hiệu lực: ngay lập tức với thay đổi có lợi cho hội viên, đúng ngày với thay đổi đã báo trước | `rules`, như trên |
| `program.rules.failed` | Không đưa được thay đổi % hoàn điểm hoặc hạn điểm lên chain | `version`, `change`, `outcome`, `reason` |

`outcome` là `FAILED` khi chưa có gì lên chain, nên Owner có thể yêu cầu lại. Là `UNKNOWN` khi thay đổi có thể đã lên chain: OctaP không bao giờ thử lại, operator kiểm tra chain, và không thay đổi cùng loại nào được duyệt cho đến lúc đó. `changeRequestId` chỉ null với thay đổi làm trước khi request mang trường này, hoặc thay đổi do worker áp dụng đúng ngày.

Dùng `program.rules.scheduled` để báo trước cho khách hàng, ví dụ "Từ 9/1/2027, 1 điểm = 5 ₫". `GET /v1/credits/program/rules` (`getProgramRules()` trong `@octap/sdk`) trả về các phiên bản này bất cứ lúc nào.

## license.activated, license.renewed và license.upgraded

Một chuyển khoản đã trả cho một đơn license của bạn. `license.renewed` khi license mới nối tiếp license đang còn hiệu lực (còn hạn hoặc đang ân hạn): nó bắt đầu từ `endsAt` của license đó nên không mất ngày nào. `license.activated` khi không có license nào đang hiệu lực: nó bắt đầu từ lúc tiền về. `license.upgraded` khi gói mua có hạng cao hơn license đang chạy: nó bắt đầu ngay, và phần còn lại của license cũ (cùng license gia hạn đang chờ, nếu có) được cộng thêm thành `bonusDays` của gói mới.

| Field | Kiểu | Mô tả |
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

| Field | Kiểu | Mô tả |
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

| Field | Kiểu | Mô tả |
| --- | --- | --- |
| `changeRequestId` | `string` | Mọi event |
| `effectiveAt` | `string` | `organization.suspension_scheduled`: lúc có hiệu lực |
| `suspendedAt` | `string` | `organization.suspended` |
| `notice` | `string \| null` | Lên lịch và tạm ngưng: lời OctaP viết cho đội của bạn, hoặc null |
| `contactEmail` | `string \| null` | Lên lịch và tạm ngưng: nơi viết cho OctaP nếu bạn nghĩ đây là nhầm lẫn |

## Event vòng đời voucher

`voucher.created`, `voucher.submitted`, `voucher.returned`, `voucher.activated`, `voucher.publish.failed`, `voucher.paused`, `voucher.archived`, `voucher.revoked` và `voucher.expired` giúp catalog của bạn khớp với OctaP. Mỗi event được xếp hàng trong cùng database transaction với thay đổi mà nó báo. Mỗi event mang voucher đúng như ngay sau thay đổi đó:

| Field | Kiểu | Mô tả |
| --- | --- | --- |
| `voucherId` | `string` | |
| `code` | `string` | |
| `title` | `string` | |
| `batchId` | `string \| null` | Batch tạo ra nó, hoặc batch import nó gần nhất |
| `status` | `string` | `DRAFT`, `PENDING_APPROVAL`, `ACTIVE`, `PAUSED`, `ARCHIVED`, … |
| `publishStatus` | `string` | `NOT_PUBLISHED`, `PUBLISHING`, `PUBLISHED` hoặc `FAILED` |
| `suiTermsId` | `string \| null` | Điều khoản on-chain, khi đã publish |
| `createdBy` | `{ type: 'USER' \| 'API_CREDENTIAL'; id: string } \| null` | |
| `activatedBy` | `{ type: 'USER' \| 'API_CREDENTIAL'; id: string } \| null` | Người activate nó, hoặc Owner đã duyệt nó |
| `activatedAt` | `string \| null` | |
| `updatedAt` | `string` | |

| Event | Gửi khi |
| --- | --- |
| `voucher.created` | Một voucher được tạo riêng lẻ hoặc qua batch, hoặc một code đã archive được import lại. Tạo với `ACTIVE` thì sau đó có `voucher.submitted`, hoặc `voucher.activated` khi đã publish. |
| `voucher.submitted` | Một lần activate đang chờ Owner, vì tổ chức của bạn yêu cầu duyệt. Có thêm `approvalRequestId` và `submittedBy`. |
| `voucher.returned` | Một lần gửi duyệt bị từ chối hoặc rút lại, voucher quay về `DRAFT`. Có thêm `approvalRequestId`, `outcome` (`REJECTED` hoặc `WITHDRAWN`), `reason` và `reviewedById`. |
| `voucher.activated` | Voucher đã `ACTIVE` và khách hàng claim được: chain xác nhận điều khoản, hoặc voucher đang tạm dừng được chạy lại. Hãy bắt đầu bán theo event này, không theo response của lệnh activate. |
| `voucher.publish.failed` | Điều khoản không lên được chain. Sửa voucher rồi activate lại. |
| `voucher.paused` | Owner hoặc API key đã tạm dừng nó. Claim dừng lại. |
| `voucher.archived` | Batch của nó bị archive trước khi lên chain. Voucher không dùng được nữa. |
| `voucher.revoked` | Owner thu hồi một voucher đã lên chain mà chưa ai nhận hay được tặng. Voucher ở trạng thái `REVOKED`: không ai nhận được nữa và không khôi phục được, nên hãy gỡ nó khỏi catalog của bạn. Mang thêm `revokedAt`, `revokedBy` và `reason`. |
| `voucher.expired` | Thời hạn claim (`expiresAt`) đã đóng khi voucher đang chạy, tạm dừng hoặc hết số lượng. Voucher chuyển sang `EXPIRED`: không ai claim được nữa, và không tạm dừng hay chạy lại được. Voucher khách đã nhận vẫn giữ hạn dùng riêng (`voucher.member_expired`). |

Lần duyệt không có event riêng: việc publish bắt đầu, sau đó là `voucher.activated` hoặc `voucher.publish.failed`. Voucher bị tạm dừng trong lúc publish vẫn tạm dừng sau khi publish xong, nên chỉ gửi `voucher.activated` khi được chạy lại. Hết số lượng không gửi event. Event hết hạn đến trong khoảng một phút sau hạn.
