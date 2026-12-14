---
title: Định danh và điểm
description: Các method Node SDK để xác minh khách hàng, tích điểm, đọc số dư và tiêu điểm.
---

## verifyCustomer

Kiểm tra token của khách lấy từ `getIdToken()` của Browser SDK. Không ghi gì vào hệ thống.

`POST /v1/identity/verify` · Scope: `read`

```ts
verifyCustomer(token: string, options?): Promise<VerifyCustomerResponse>
```

| Trường trả về | Kiểu | Mô tả |
| --- | --- | --- |
| `endUserId` | `string \| null` | Chỉ `null` nếu tài khoản của khách bị xóa sau khi đăng nhập |
| `suiAddress` | `string` | Địa chỉ của khách hàng |
| `memberId` | `string \| null` | ID của họ trong tổ chức của bạn. Khi đăng nhập, khách đã được ghi danh làm thành viên, nên chỉ `null` nếu tư cách thành viên bị xóa. |
| `active` | `boolean` | Chỉ true khi các thao tác phần thưởng sẽ chấp nhận thành viên này |

Ném `OctaApiError` với status 401 nếu token không hợp lệ, hết hạn, hoặc được cấp cho tổ chức khác.

## earnPoints

Ghi nhận một lần tích điểm cho giao dịch mua. [Hướng dẫn](/vi/guides/earn-and-reverse-points/)

`POST /v1/credits/earn` · Scope: `write`

```ts
earnPoints(request: EarnPointsRequest, options?): Promise<EarnPointsResponse>
```

| Tham số | Kiểu | Mô tả |
| --- | --- | --- |
| `organizationEndUserId` | `string` | **Bắt buộc.** Thành viên. |
| `purchaseAmount` | `number` | **Bắt buộc.** Số nguyên dương an toàn, theo đơn vị nhỏ nhất của loại tiền. |
| `idempotencyKey` | `string` | **Bắt buộc.** Không đổi qua các lần thử lại. |
| `receiptReference` | `string` | Mã tham chiếu của bạn. |
| `metadata` | `object` | Dữ liệu của bạn, lưu cùng giao dịch. |
| `campaignId` | `string` | Campaign có hệ số nhân áp dụng. Campaign phải thuộc tổ chức của bạn, đang `ACTIVE`, trong thời hạn và có hệ số nhân, nếu không request trả 422. Bỏ trống khi tích điểm thường. |

Nếu thành viên có hạng thành viên được cộng thêm điểm, OctaP tự cộng. Bạn không cần gửi gì thêm. Campaign và hạng cộng dồn với nhau: 2x và 1.5x thành 2.5x, và tổng không bao giờ quá 10x.

| Trường trả về | Kiểu | Mô tả |
| --- | --- | --- |
| `transactionId` | `string` | |
| `organizationEndUserId` | `string` | |
| `purchaseAmount` | `number \| null` | Chỉ `null` với giao dịch cũ |
| `estimatedPoints` | `number \| null` | Có giá trị khi `PENDING` |
| `pointsEarned` | `number \| null` | Số điểm thực tế, sau khi xác nhận |
| `newBalance` | `number` | Số dư đã xác nhận, chưa gồm lần tích điểm đang chờ này |
| `status` | [`LoyaltyTxStatus`](/vi/reference/status-values/) | |
| `idempotencyKey` | `string` | |
| `multiplierBps` | `number` | Tổng hệ số nhân: 10000 là 1x (không cộng), 25000 là 2.5x |
| `level` | `{ id, name, multiplierBps } \| null` | Hạng của thành viên đã cộng thêm điểm, hoặc `null` |

## listCampaigns

Liệt kê các campaign của bạn, mới nhất trước, không gồm campaign đã lưu trữ. Owner tạo và duyệt campaign trên console; máy bán hàng đọc danh sách ở đây để thu ngân chọn.

`GET /v1/campaigns` · Scope: `read`

```ts
listCampaigns(query?: { live?: boolean }, options?): Promise<CampaignDto[]>
```

Với `live: true`, chỉ trả các campaign có `earnBoostLive` là `true`: đang `ACTIVE`, trong khoảng `startsAt`–`endsAt` và có `multiplierBps`. Gửi `id` được chọn làm `campaignId` trong [`earnPoints`](#earnpoints).

| Trường trả về | Kiểu | Mô tả |
| --- | --- | --- |
| `id` | `string` | Gửi làm `campaignId` |
| `name`, `description` | `string`, `string \| null` | |
| `status` | `'DRAFT' \| 'ACTIVE' \| 'PAUSED' \| 'ENDED' \| 'ARCHIVED'` | Campaign `ACTIVE` hoặc `PAUSED` tự chuyển sang `ENDED` khi đã qua `endsAt` |
| `startsAt`, `endsAt` | `string` | ISO 8601 |
| `multiplierBps` | `number \| null` | 20000 là x2. `null` với campaign chỉ gom voucher |
| `earnBoostLive` | `boolean` | Lần tích điểm gửi kèm campaign này hiện có được nhân điểm không |

Campaign có thể hết hiệu lực giữa lúc lấy danh sách và lúc tích điểm, khi đó request trả 422: tích điểm lại không kèm `campaignId`, hoặc lấy lại danh sách.

## getCampaign

`GET /v1/campaigns/:campaignId` · Scope: `read`

```ts
getCampaign(campaignId: string, options?): Promise<CampaignDto>
```

Campaign của tổ chức khác trả 404.

## getMembership

Đọc các hạng thành viên của bạn, từ thấp lên cao. Khi tính năng hạng đang tắt, `levels` rỗng.

`GET /v1/membership` · Scope: `read`

```ts
getMembership(options?): Promise<MembershipSettingsDto>
```

| Trường trả về | Kiểu | Mô tả |
| --- | --- | --- |
| `mode` | `'OFF' \| 'OCTAP' \| 'OWN_CODE'` | `OCTAP`: OctaP tự xếp hạng thành viên theo một quy tắc. `OWN_CODE`: server của bạn đặt hạng bằng `setMemberLevel` |
| `rule` | `'POINTS_EARNED' \| 'MONEY_SPENT' \| 'PURCHASE_COUNT' \| 'MANUAL' \| null` | Điều gì đưa thành viên lên hạng |
| `downgrade` | `'NEVER' \| 'YEARLY'` | |
| `levels` | `MembershipLevelDto[]` | Mỗi hạng có `id`, `name`, `target` và `multiplierBps` |

## getMemberProfile

Đọc tên, email, trạng thái và hạng của một thành viên. Số điện thoại chỉ có khi khách chia sẻ nó với doanh nghiệp của bạn. Chỉ dùng trên server, ví dụ để gửi email cho khách sau sự kiện `membership.level.changed`.

`GET /v1/members/:memberId` · Scope: `read`

```ts
getMemberProfile(memberId: string, options?): Promise<MemberProfile>
```

## getMemberLevel

Đọc hạng hiện tại của một thành viên và còn bao xa tới hạng tiếp theo.

`GET /v1/membership/members/:memberId` · Scope: `read`

```ts
getMemberLevel(memberId: string, options?): Promise<MembershipProgressDto>
```

`level` là `null` khi thành viên chưa có hạng hoặc tính năng hạng đang tắt. `progress` chỉ có khi OctaP xếp hạng theo một quy tắc có đếm: `total` là số đã tích lũy, `next` cho biết hạng kế tiếp và `remaining` còn thiếu.

## setMemberLevel

Đặt hạng cho một thành viên, hoặc bỏ hạng với `levelId: null`. Ở chế độ `OWN_CODE`, đây là cách hạng do bạn tính được đưa vào OctaP. Khi OctaP đang tự xếp hạng, hạng đặt ở đây được xem như đặt tay, và quy tắc sẽ không thay đổi nó.

`PUT /v1/membership/members/:memberId/level` · Scope: `write`

```ts
setMemberLevel(memberId: string, input: { levelId: string | null; reason?: string }, options?): Promise<MembershipProgressDto>
```

License của bạn phải có tính năng hạng thành viên. Khi tính năng hạng đang tắt, request trả 409; hạng của tổ chức khác trả 404. `reason` được lưu trong lịch sử hạng của thành viên, nên đừng ghi dữ liệu cá nhân vào đó.

## getBalance

Đọc số dư của thành viên.

`GET /v1/credits/members/:memberId/balance` · Scope: `read`

```ts
getBalance(memberId: string, options?): Promise<CreditBalanceSnapshot>
getBalance(programId: string, memberId: string, options?): Promise<BalanceSnapshot>
```

| Trường trả về | Kiểu | Mô tả |
| --- | --- | --- |
| `organizationEndUserId` | `string` | |
| `confirmedBalance` | `number` | Số điểm tiêu được |
| `pendingEarn` | `number` | Số điểm ước tính đang về |
| `pendingRedemption` | `number` | Số điểm đang giữ cho một lệnh tiêu |
| `lifetimeEarned` | `number` | |
| `lifetimeRedeemed` | `number` | |
| `asOfCheckpoint` | `string \| null` | Checkpoint Sui gần nhất đã được đọc |
| `observedAt` | `string` | Thời điểm đọc, theo ISO 8601 |
| `stale` | `boolean` | True khi còn khoản đang chờ |
| `creditAccountId` | `string \| null` | `CreditAccount` của thành viên trên Sui; `null` cho tới lần tích điểm đầu tiên mở nó |

Với key sandbox (`octap_test_`), đây là số dư sandbox của thành viên, kèm `isSandbox: true`. `creditAccountId` là `null` cho tới lần tích điểm sandbox đầu tiên, sau đó là `sandbox_…`: không có gì trên Sui nên đừng mở nó trên explorer, nhưng bước kiểm tra "tài khoản đã mở" vẫn qua như khi chạy thật.

Khi truyền `programId`, giá trị có thể là ID của chương trình trong OctaP hoặc ID trên chain, giá trị khác trả 404. Dạng này trả về `BalanceSnapshot`: `confirmed_balance`, `pending_earn` và `pending_redemption` dạng chuỗi, cùng `as_of_checkpoint`, `observed_at` và `stale`.

## getIssuanceBudget

Đọc số điểm chương trình của bạn còn được phát, trực tiếp từ chain. [Khái niệm](/vi/concepts/issuance-budget/)

`GET /v1/credits/budget` · Scope: `read`

```ts
getIssuanceBudget(options?): Promise<IssuanceBudgetDto>
```

| Trường trả về | Kiểu | Mô tả |
| --- | --- | --- |
| `organizationId` | `string` | |
| `remaining` | `number` | Số điểm còn lại trên mọi shard. Các lần tích điểm đang xử lý chưa bị trừ. |
| `initialBudget` | `number` | Số đặt lúc thiết lập chương trình, trước mọi lần nạp thêm |
| `capacity` | `number` | `initialBudget` cộng mọi lần nạp thêm đã áp dụng |
| `warningThreshold` | `80 \| 95 \| null` | Mức phần trăm đã dùng mà shard đầy nhất đã vượt |
| `shards` | `{ shardId, remaining }[]` | Shard không mượn nhau |
| `recentTopUps` | `{ operationId, amount, status, createdAt }[]` | Các lần nạp thêm, mới nhất trước, tối đa 20 |
| `observedAt` | `string` | Thời điểm đọc, theo ISO 8601 |

Ném `OctaApiError` với status 404 nếu bạn không có chương trình đang hoạt động, và 503 nếu không đọc được chain.

## getLicense

Đọc license của tổ chức: gói nào, tới khi nào, gồm những gì, và đã dùng bao nhiêu mỗi hạn mức.

`GET /v1/license` · Scope: `read`

```ts
getLicense(options?): Promise<OrganizationLicenseDto>
```

| Trường trả về | Kiểu | Mô tả |
| --- | --- | --- |
| `organizationId` | `string` | |
| `license` | `LicenseDto \| null` | `null` nếu tổ chức chưa có license |
| `license.tier` | `'TRIAL' \| 'STARTER' \| 'GROWTH' \| 'ENTERPRISE'` | |
| `license.startsAt`, `license.endsAt` | `string` | Theo ISO 8601 |
| `license.state` | `'ACTIVE' \| 'GRACE' \| 'EXPIRED'` | `GRACE` trong 7 ngày sau `endsAt` (`graceEndsAt`), sau đó là `EXPIRED` |
| `license.daysLeft` | `number` | Số ngày còn lại tới `endsAt`, 0 khi đã qua |
| `license.entitlements` | `{ features, limits }` | License gồm những gì, đúng như lúc được cấp. Hạn mức `null` là không giới hạn |
| `usage` | `LicenseUsage \| null` | `transactionsMonthly` (giao dịch tích và đổi điểm đã xác nhận trong tháng license, từ `periodStart` tới `periodEnd`; tháng cuối kết thúc ở `endsAt`), `members` (đang hoạt động, không bị chặn hay chưa xác minh), `apiKeys` (đang hoạt động), `teamMembers` (Owner và Business Developer đang hoạt động) |

## listTransactions

Liệt kê giao dịch của thành viên theo từng trang, mới nhất trước.

`GET /v1/credits/members/:memberId/transactions` · Scope: `read`

```ts
listTransactions(memberId: string, options?: RequestOptions & { limit?: number; cursor?: string; from?: string; to?: string }): Promise<LoyaltyTransactionPage>
```

Trả về `{ items, nextCursor }`. `limit` từ 1 đến 100, mặc định 25. Để đọc trang tiếp theo, truyền lại `nextCursor` vào `cursor`; ở trang cuối `nextCursor` là `null`. `cursor` không thuộc giao dịch của thành viên này trả về 400.

Để đọc một khoảng thời gian, truyền `from` (tính cả mốc này) và `to` (không tính mốc này), mỗi giá trị là ngày giờ ISO 8601 có múi giờ hoặc `Z`, ví dụ `2026-11-01T00:00:00+07:00`. Có thể bỏ một trong hai. Ngày sai định dạng, hoặc `from` không trước `to`, trả về 400.

```ts
// Mọi giao dịch của thành viên này trong tháng 11/2026, theo giờ Việt Nam.
const november = await client.listTransactions(memberId, {
  from: '2026-11-01T00:00:00+07:00',
  to: '2026-12-01T00:00:00+07:00',
});
```

```ts
let cursor: string | undefined;
do {
  const page = await client.listTransactions(memberId, { limit: 100, cursor });
  for (const tx of page.items) handle(tx);
  cursor = page.nextCursor ?? undefined;
} while (cursor);
```

Với lần tích điểm chưa xác nhận, `pointsAmount` là `null` và `estimatedPoints` chứa số ước tính. Lần tích điểm thất bại có `null` ở cả hai.

## listOrganizationTransactions

Liệt kê giao dịch của cả tổ chức, mới nhất trước, kèm bằng chứng trên Sui của mỗi giao dịch đã xác nhận. Mở `blockchainDigest` trên một Sui explorer để khách hàng xem bản ghi công khai.

`GET /v1/credits/transactions` · Scope: `read`

```ts
listOrganizationTransactions(query?: OrganizationTransactionQuery, options?): Promise<LoyaltyTransactionPage>
```

| Tham số | Kiểu | Mô tả |
| --- | --- | --- |
| `type` | `LoyaltyTxType` | Chỉ loại này, ví dụ `EARN` |
| `status` | `LoyaltyTxStatus` | Chỉ trạng thái này, ví dụ `CONFIRMED` |
| `memberId` | `string` | Chỉ thành viên này |
| `campaignId` | `string` | Chỉ các lần tích điểm được chiến dịch này nhân điểm |
| `credentialId` | `string` | Chỉ những gì API key này đã ghi, kể cả key đã thu hồi |
| `from` | `string` | Chỉ giao dịch tạo từ mốc ngày giờ ISO 8601 này trở đi (có múi giờ hoặc `Z`) |
| `to` | `string` | Chỉ giao dịch tạo trước mốc ngày giờ ISO 8601 này; phải sau `from` |
| `limit` | `number` | 1–100 |
| `cursor` | `string` | `nextCursor` của trang trước |

Trả về `{ items, nextCursor }`, như `listTransactions`. Giao dịch đã xác nhận có `blockchainDigest` và `confirmedAt`. Cursor vẫn dùng được khi trạng thái của giao dịch đó đổi sau này.

Với key sandbox (`octap_test_`), đây là lịch sử sandbox của bạn: mỗi dòng có `isSandbox: true`, và digest `sandbox_…` không có gì trên Sui nên đừng mở nó trên explorer. Khi đó `credentialId` là một key sandbox, còn `campaignId` trả 400: dòng sandbox không lưu chiến dịch.

## getProgram

Đọc chương trình của bạn và chính sách tích điểm đã công bố trên Sui, đặt cạnh luật mà OctaP đang áp dụng.

`GET /v1/credits/program` · Scope: `read`

```ts
getProgram(options?): Promise<ProgramEvidence>
```

| Trường trả về | Kiểu | Mô tả |
| --- | --- | --- |
| `programId` | `string` | |
| `status` | `string` | |
| `earnBps` | `number` | % hoàn OctaP áp dụng, tính theo basis point của giá trị mua |
| `pointValueVnd` | `number` | Số ₫ giảm được của 1 điểm hiện tại: tiền giảm = số điểm × `pointValueVnd` |
| `pendingPointValue` | `{ vnd, effectiveAt } \| null` | Lần giảm giá trị điểm đã hẹn, hoặc `null` |
| `expiryMs` | `number` | Thời hạn của điểm đã tích |
| `policyStatus` | `'MATCH' \| 'MISMATCH' \| 'UNAVAILABLE'` | `MATCH` khi luật trên chain đúng là luật OctaP áp dụng. `UNAVAILABLE` khi không đọc được chain. |
| `policy` | `ProgramPolicyEvidence \| null` | Chính sách trên chain: `version`, `earnBps`, `expiryMs`, `publishedDigest`, `publishedAt`. `null` khi `UNAVAILABLE`. |

## getProgramRules

Đọc luật của chương trình qua các thời kỳ.

`GET /v1/credits/program/rules` · Scope: `read`

```ts
getProgramRules(options?): Promise<ProgramRules>
```

| Trường trả về | Kiểu | Mô tả |
| --- | --- | --- |
| `current` | `ProgramRulesVersion` | Luật đang áp dụng |
| `upcoming` | `ProgramRulesVersion[]` | Các thay đổi đã báo trước cho một ngày sau, gần nhất trước. Thay đổi bất lợi cho thành viên phải chờ hết thời gian báo trước của chương trình |
| `history` | `ProgramRulesVersion[]` | Mọi phiên bản đã từng áp dụng, mới nhất trước, gồm cả `current` |

Hiện `upcoming` cho khách, ví dụ "Từ 9/1/2027, 1 điểm = 5 ₫". Webhook [`program.rules.scheduled`](/vi/reference/webhook-events/#thay-đổi-chương-trình-và-ngân-sách) báo cho bạn khi một thay đổi được công bố.

## getBalanceReconciliation

So số dư của một thành viên mà OctaP ghi nhận với số `CreditAccount` của họ trên Sui có thể chi.

`GET /v1/credits/members/:memberId/reconciliation` · Scope: `read`

```ts
getBalanceReconciliation(memberId: string, options?): Promise<BalanceReconciliation>
```

| Trường trả về | Kiểu | Mô tả |
| --- | --- | --- |
| `status` | `'MATCH' \| 'PENDING' \| 'MISMATCH' \| 'UNAVAILABLE'` | `PENDING`: vẫn còn thao tác của thành viên này đang lên chain, hãy hỏi lại sau ít giây. `MISMATCH`: không còn gì đang xử lý mà hai số vẫn khác nhau. |
| `creditAccountId` | `string \| null` | `null` trước lần tích điểm đầu tiên của thành viên |
| `recordedBalance` | `number` | `confirmedBalance` của OctaP |
| `ledgerBalance` | `number \| null` | Số điểm chain cho biết có thể chi; `null` khi `UNAVAILABLE` |
| `difference` | `number \| null` | `ledgerBalance - recordedBalance` |
| `checkedAt` | `string` | ISO 8601. Kết quả được cache tối đa 30 giây. |

## reservePosRedemption

Giữ điểm của thành viên và trả về bytes để họ ký. [Hướng dẫn](/vi/guides/redeem-points-at-checkout/)

`POST /v1/credits/redeem/reserve` · Scope: `write`

```ts
reservePosRedemption(request: ReservePosRedemptionRequest, options?): Promise<ReservePosRedemptionResponse>
```

| Tham số | Kiểu | Mô tả |
| --- | --- | --- |
| `organizationEndUserId` | `string` | **Bắt buộc.** |
| `pointsAmount` | `number` | **Bắt buộc.** Lớn hơn 0. |
| `idempotencyKey` | `string` | **Bắt buộc.** |
| `orderReference` | `string` | **Bắt buộc.** Mã đơn hàng của bạn, 1–100 ký tự, không chứa dữ liệu cá nhân. |
| `discountAmount` | `number` | **Bắt buộc.** Mức giảm cho đơn đó, theo đơn vị chính của `currency`. Lớn hơn 0. |
| `currency` | `string` | **Bắt buộc.** Mã ISO 4217, ví dụ `VND`. |

Ba tham số cuối được băm vào giao dịch đổi điểm trên chain mà khách hàng ký.

| Trường trả về | Kiểu | Mô tả |
| --- | --- | --- |
| `transactionId` | `string` | |
| `digest` | `string \| null` | Chỉ `null` nếu idempotency key này đã xử lý xong |
| `transactionBytes` | `string \| null` | Base64, để khách hàng ký |
| `status` | [`LoyaltyTxStatus`](/vi/reference/status-values/) | |
| `idempotencyKey` | `string` | |

## finalizePosRedemption

Gửi chữ ký của khách hàng. Hủy request cũng không hoàn tác được giao dịch đã gửi.

`POST /v1/credits/redeem/finalize` · Không cần key: chữ ký của khách cho phép lệnh này

```ts
finalizePosRedemption(request: { digest: string; signature: string }, options?): Promise<FinalizePosRedemptionResponse>
```

Trả về `transactionId`, `organizationEndUserId`, `pointsRedeemed`, `newBalance`, `status` và `blockchainDigest`.

## reverseTransaction

Hoàn một giao dịch `EARN` hoặc `REDEEM` đã xác nhận. [Hướng dẫn](/vi/guides/earn-and-reverse-points/)

`POST /v1/credits/transactions/:transactionId/reverse` · Scope: `write`

```ts
reverseTransaction(request: ReverseTransactionRequest, options?): Promise<ReverseTransactionResponse>
```

| Tham số | Kiểu | Mô tả |
| --- | --- | --- |
| `transactionId` | `string` | **Bắt buộc.** Giao dịch cần hoàn. |
| `idempotencyKey` | `string` | **Bắt buộc.** |
| `reason` | `string` | **Bắt buộc.** |

Trả về `reversalTransactionId`, `reversedTransactionId`, `organizationEndUserId`, `pointsAmount`, `newBalance` và `idempotencyKey`. Lần tích điểm mà điểm đã bị tiêu, đang bị một lần đổi điểm giữ lại, hoặc sẽ hết hạn trong 10 phút thì không hoàn được: `409`.
