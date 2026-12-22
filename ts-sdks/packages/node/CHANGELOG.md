# Changelog

## Unreleased

## 0.10.2

Widens the `@octap/contracts` range to `^0.11.0`. No code change.

## 0.10.1

- Widens the `@octap/contracts` range to `^0.10.0`. No code change.

## 0.10.0

Needs `@octap/contracts` 0.9.0 or later.

### Added

- `cancelRedemption(transactionId)`: cancels a redemption (a checkout redemption or a paid voucher claim)
  still waiting for the customer's signature. Its points are spendable again at once, a paid claim's
  voucher goes back to the stock, and `credits.redemption.failed` fires with `failureCode: "CANCELLED"`.
  A 409 once the customer has signed. Left alone, an unsigned hold is still released after 30 minutes.
- `cancelVoucherUse({ idempotencyKey })`: cancels a prepared voucher use the customer hasn't signed.
- `listOrganizationTransactions` takes `receiptReference`: the transactions of one order number.
- A sandbox key now reverses transactions, claims vouchers and uses them, on the sandbox ledger.
- `earnPoints` answers 409 `ORDER_ALREADY_EARNED` for an order number that already earned under another key.

## 0.9.0

Needs `@octap/contracts` 0.7.0 or later.

### Changed

- `earnPoints` no longer answers 422 when the issuance budget can't cover the earn: the earn comes back
  as `AWAITING_BUDGET` and waits up to 72 hours for a top-up (see `credits.earn.awaiting_budget`).
  `reverseTransaction` on a waiting earn cancels it, with `pointsAmount: 0`.

## 0.8.6

Additive only. Needs `@octap/contracts` 0.6.8 or later.

### Added

- `listOrganizationTransactions({ credentialId })`: only what one API key wrote (its earns, the
  redemptions it opened, the points its voucher claims took, and its reversals), revoked keys included.

## 0.8.5

Additive only. Needs `@octap/contracts` 0.6.6 or later.

### Added

- Webhook `activity.unrecognised` and its type `ActivityUnrecognisedEventData`: a customer's account spent points,
  claimed a voucher or used one in a transaction OctaP didn't prepare. OctaP gives back what was taken on its own;
  don't deliver a benefit for it.

## 0.8.4

Additive only. Needs `@octap/contracts` 0.6.0 or later.

### Added

- `getProgramRules()`: your program's rules over time, as `ProgramRules`: the version in force, the changes
  announced for a later date and every version so far, each with its notice period, announcement and effective
  date. A change that gives members less applies only after the program's notice period (30–90 days); show it to
  customers as "From <date>, …". `read` scope.
- Webhooks `program.rules.scheduled`, `program.rules.changed` and `program.rules.failed`.

## 0.8.3

Additive only: nothing that worked before changes. Needs `@octap/contracts` 0.5.2 or later.

### Added

- `listVoucherCopies(voucherId, query?)`: the copies members hold of one voucher, newest first, with
  who holds each, how they got it, the points paid, the order it was used on and its Sui
  transactions. Filter by `status` or a `serial` prefix; page with `cursor`. `read` scope.

## 0.8.2

Needs `@octap/contracts` 0.5.0 or later. No API change in this package.

### Changed

- `getProgram()` now carries `pointValueVnd`: a store computes a discount as points ×
  `pointValueVnd`. An `earn` of a purchase too small for a whole point returns `pointsEarned: 0` instead of a 400.

## 0.8.1

Additive only: nothing that worked before changes. Needs `@octap/contracts` 0.4.4 or later.

### Added

- `listOrganizationTransactions({ campaignId })`: only the earns that campaign boosted.


## 0.8.0

Additive only: nothing that worked before changes. Needs `@octap/contracts` 0.4.0 or later.

### Added

- `getMemberProfile(memberId)`: a member's profile (name, email, status and level; the phone number only when the
  customer shared it with your business), for example to email a customer when a `membership.level.changed`
  webhook says they moved up. `read` scope.

## 0.7.0

Additive only: nothing that worked before changes. Needs `@octap/contracts` 0.4.0 or later.

### Added

- `listEvents({ after, limit })` (OCT-429): the organization's webhook events in order, for a receiver
  to read what it missed while it was down. `read` scope.
- `verifyWebhookSignature` and `constructWebhookEvent` read the new `x-octap-webhook-signature` header
  (`t=…,v1=…`), refuse a timestamp more than 5 minutes off (`VerifyWebhookOptions.toleranceSeconds`),
  and accept any of its signatures while a secret is being changed. The old `x-octap-signature` value
  still verifies. Move to the new header: Core stops sending the old one in a later release.

## 0.6.0

Additive only: nothing that worked before changes. Needs `@octap/contracts` 0.3.5 or later.

### Added

- Extra points by level (OCT-411): each level has a `multiplierBps`. `earnPoints` returns the whole
  `multiplierBps` and the `level` that gave extra points, and transactions show them too. Nothing to send:
  OctaP adds a member's level on its own.
  Without `membership.levels` in the license, earns get no extra points from a level (never refused),
  and `getMemberLevel` reports each level's `multiplierBps` as 10000, what an earn gets.
- `license.expiry_notice` webhooks carry `featuresLost` and `nextPlanName`.
- `reissueVoucher(voucherOwnershipId, { idempotencyKey, reason })` (OCT-263) gives a customer a used
  voucher's benefit back as a new voucher of the same kind, for example for a booking cancelled in time.
  Once per used voucher, never with a points refund of it, and with no points, stock or per-member slot.
  `voucher.granted` reports it with `reissuedFromOwnershipId`. `write` scope.

## 0.5.1

Types only: the requests sent are unchanged. Needs `@octap/contracts` 0.3.4 or later.

### Added

- Several vouchers with one signature (OCT-218): `prepareVoucherUse({ serialCodes, idempotencyKey,
  orderReference? })` prepares 1–5 of one customer's vouchers as one transaction they sign once, and
  answers `PrepareVoucherUsesResponse`. `finalizeVoucherUse<RedeemVouchersResponse>()` reads the
  list. One `serialCode` answers as before, plus `vouchers` and `orderReference`.

## 0.5.0

Needs `@octap/contracts` 0.3.2 or later.

### Added

- On-chain evidence for vouchers (OCT-328): `getVoucherTermsLedger(voucherId)` returns the Sui
  transaction that froze a voucher's terms and the object holding them;
  `getVoucherOwnershipLedger(memberId, voucherOwnershipId)` returns a member's voucher on Sui (issued,
  latest use, refund), each step a `LedgerRecord`. `read` scope.
- Transactions from `listOrganizationTransactions`, `listTransactions` and the issuance budget's
  `recentTopUps` carry a `ledger` record: whether the write reached Sui, its digest and when.

- Membership levels (OCT-408): `getMembership()` lists your levels, `getMemberLevel(memberId)` reads a
  member's level and progress, and `setMemberLevel(memberId, { levelId, reason? })` sets or clears it.
  Needs `@octap/contracts` with the membership types.
  `setMemberLevel` is refused with 402 when the license doesn't include `membership.levels`, and with
  409 in own-code mode when the Owner set the member's level by hand.

## 0.4.0

### Changed

- Customer tokens are bound to one organization (OCT-394). `verifyCustomer(token)` takes the
  customer token from `@octap/browser-sdk` 0.2's `getIdToken()`, no longer a Google id_token, and
  answers 401 for a token issued for another organization than your API key's. Its result type,
  `VerifyCustomerResponse`, is exported.
- `baseUrl` defaults to `https://api.octap.biz` (exported as `DEFAULT_BASE_URL`) instead of
  `http://localhost:3000`.

### Added

- `getLicense()` (OCT-329): your organization's license (plan, `startsAt`, `endsAt`, `state`
  `ACTIVE`/`GRACE`/`EXPIRED`, what it includes) and how much of each limit is in use this license
  month. `read` scope.
- License limits (OCT-329): a request the license doesn't cover answers **402** with `code`
  `LICENSE_LIMIT_REACHED` (`limit`, `used`, `allowed`: the plan's limit) or `LICENSE_FEATURE_NOT_INCLUDED`
  (`feature`). Earn, POS reserve and paid claims stop at 110% of the monthly transactions; voucher
  batches need `voucher.batches`, sandbox keys need `sandbox`. Types: `LicenseErrorBody`,
  `LicenseErrorCode`.
- Webhook `license.usage_threshold` (`LicenseUsageThresholdEventData`): sent once per license month
  at 80% and at 100% of the monthly transactions.
- License expiry (OCT-329): 7 days after a license ends (its grace period), earns, POS reserves and
  paid voucher claims answer **402 `LICENSE_EXPIRED`**; everything else keeps working. Webhook
  `license.expiry_notice` (`LicenseExpiryNoticeEventData`) is sent 30, 7 and 1 days before the end,
  when the grace period starts and when it is over (`stage`), once each. Types:
  `LicenseExpiryStage`, `LICENSE_EXPIRY_STAGES`, `LICENSE_EXPIRY_REMINDER_DAYS`.
- License purchases (OCT-330): webhooks `license.activated`, `license.renewed` and `license.upgraded`
  (`LicensePurchasedEventData`) when a bank transfer pays a license order, and
  `license.payment_needs_attention` (`LicensePaymentNeedsAttentionEventData`) when one couldn't
  (too little, expired, canceled or already paid). Types: `LicenseOrderDto`, `PaymentTransferStatus`,
  `PaymentUnmatchedReason`.
- Campaigns (OCT-340): `earnPoints({ ..., campaignId })` applies an Owner's time-boxed campaign
  multiplier (up to 10x, from the issuance budget); a campaign that isn't `ACTIVE`, is outside its
  dates or has no multiplier is a 422, never an earn at the base rate. `createVouchers(items,
  { campaignId })` puts a batch's vouchers in a campaign. `VoucherDto.campaignId`, and
  `credits.earned` webhooks carry `campaignId` when a campaign boosted the earn. Needs
  `@octap/contracts` with the campaign types.
- Transactions by date: `listOrganizationTransactions({ from, to })` and `listTransactions(memberId,
  { from, to })` keep the transactions created from `from` (included) to `to` (excluded), ISO 8601
  date-times with an offset or Z. Needs `@octap/contracts` with the `from`/`to` query fields.
- `listCampaigns({ live })` and `getCampaign(id)` (`GET /v1/campaigns`, `read` scope): a POS lists
  the campaigns that boost an earn right now, so the cashier can pick one.

## 0.3.0

### Added

- On-chain evidence reads (OCT-334): `listOrganizationTransactions(query)` (the organization's
  points history with each confirmed row's Sui digest, filtered by type, status or member),
  `getProgram()` (the program's on-chain policy compared with the rules OctaP applies) and
  `getBalanceReconciliation(memberId)` (`MATCH` / `PENDING` / `MISMATCH` / `UNAVAILABLE`). All need
  only a `read` key.

## 0.2.0

### Added

- Voucher expiry webhooks (OCT-336): `voucher.expired` (a voucher's claim window closed while it was
  live, paused or sold out; `VoucherLifecycleEventData`) and `voucher.member_expired` (a customer's
  voucher reached its own deadline unused; `VoucherMemberExpiredEventData`). Each arrives once,
  within about a minute of the deadline.
- Voucher batches (OCT-303): `createVouchers(items, { dryRun, name })` creates up to 100 vouchers
  as one DRAFT batch (`dryRun` previews each item's result and writes nothing), then
  `activateVoucherBatch`, `pauseVoucherBatch`, `resumeVoucherBatch` and `archiveVoucherBatch` act
  on the whole batch and report each voucher's outcome. Read them with `listVoucherBatches` and
  `getVoucherBatch`.
- `VoucherDto.batchId`: the batch a voucher was created or re-imported in, `null` otherwise.
- `parseVoucherCsv(text, { utcOffset })` reads a CSV in the Octap voucher template (the file the
  console imports) into items for `createVouchers`, with the console's checks: each bad row is
  reported with its line and column and left out. Also exported: `VOUCHER_CSV_TEMPLATE`,
  `VOUCHER_CSV_TYPES`, `VOUCHER_BENEFIT_SCHEMA` and `suggestVoucherCode`.
- The reference documents the `octap.benefit.v1` shape of `terms` the console reads.
- `VoucherDto.createdBy`, `activatedBy` and `activatedAt` (OCT-324): who created a voucher, who took
  it live (whoever activated it, or the Owner who approved it) and when publishing started. Each is
  `{ type: 'USER' | 'API_CREDENTIAL', id }` or `null` when not recorded.
- `VoucherApprovalDto.id` and `snapshot`: the submission an Owner decides on, and its terms as
  submitted, which is what approving publishes.

### Changed

- `EXPIRED` is now actually written (OCT-336). A voucher past its claim window is `EXPIRED`, not
  `ACTIVE`, and a customer's voucher past its deadline is `EXPIRED`, not `AVAILABLE`, in every read:
  `listVouchers`, `getVoucher`, `listMemberVouchers`, `getClaim` and voucher batches. Pausing or
  resuming an `EXPIRED` voucher is a 409; its supply and metadata stay editable.

- `VoucherStatus` has a new value, `ARCHIVED`: a voucher of an archived batch that never went
  live. `listVouchers` and `getVoucher` can return it. It can't be edited, submitted or claimed;
  importing its code in a new batch brings it back as `DRAFT`. Code that switches on `status`
  should handle it.

### Breaking changes

The `admin` API key scope is gone. Managing webhooks and the voucher refund policy moved to the
console, where only the organization's Owner can do it. These methods are removed, because no API
key can call their routes any more:

| Removed | Do it in the console instead |
| --- | --- |
| `registerWebhookEndpoint` | Webhooks → register an endpoint |
| `disableWebhookEndpoint`, `enableWebhookEndpoint` | Webhooks → disable / enable |
| `rotateWebhookSecret` | Webhooks → rotate the secret |
| `replayWebhookDelivery` | Webhooks → deliveries → replay |
| `setVoucherRefundPolicy` | Refund policy → publish |

### Changed

- `listVoucherRefundPolicyHistory` needs only a `read` key (it needed `admin`).
- `reverseTransaction` can refund an expired or redeemed voucher with a `write` key when the refund
  policy allows it. It used to need `admin`; now the policy is the only gate.
- `VoucherRefundPolicyDto` has a new `createdByUserId`, the Owner who published the version from the
  console. `createdByCredentialId` is set only on versions published with an API key before 0.2.0.

`listWebhookEndpoints`, `listWebhookDeliveries`, `getVoucherRefundPolicy` and every other method are
unchanged.

## 0.1.0

First public release.
