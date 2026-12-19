---
title: Webhook events
description: Every event OctaP delivers, and the data each one carries.
---

Every event has this shape, and `data` depends on `type`:

```ts
{
  id: string;
  type: WebhookEventType;
  data: …;
  occurredAt: string; // ISO 8601, when it happened
  sequence: number; // its order in your organization: a later event has a higher one
  organizationId: string;
  apiVersion: string; // the body's version, now "2026-12-06"
}
```

`id` is stable across retries and replays, and the same for every endpoint, so deduplicate on it. Deliveries can arrive out of order: compare `sequence` (or `occurredAt`) when order matters, such as two level changes for one customer.

An endpoint receives every type unless the Owner chose some. To read events your receiver missed, see [Catch up after downtime](/guides/receive-webhooks/#catch-up-after-downtime).

| Event | Sent when | Delivery |
| --- | --- | --- |
| [`credits.earned`](#creditsearned) | An earn was accepted, and is still pending | Queued with the earn |
| [`credits.earn.confirmed`](#creditsearnconfirmed) | The chain confirmed an earn | Exactly one per transaction is queued |
| [`credits.earn.awaiting_budget`](#creditsearnawaiting_budget) | An accepted earn waits for a budget top-up | Queued when it starts waiting |
| [`credits.earn.failed`](#creditsearnfailed) | An accepted earn definitely failed | Queued with the failure |
| [`credits.redemption.confirmed`](#creditsredemptionconfirmed) | The chain confirmed a spend, for checkout or a paid voucher | Exactly one per transaction is queued |
| [`credits.reversed`](#creditsreversed) | A confirmed earn or redemption was reversed | Queued with the reversal |
| [`credits.redemption.failed`](#creditsredemptionfailed) | A spend of points will never be confirmed, and its points are back | Queued with the release |
| [`member.created`](#membercreated) | A customer joined your program for the first time | Queued with the sign-in, once per customer |
| [`membership.level.changed`](#membershiplevelchanged) | A customer's membership level changed | Queued with the change, once per change |
| [`membership.settings.changed`](#membershipsettingschanged) | An Owner saved the membership settings | Queued with the save |
| [`voucher.member_expiring`](#vouchermember_expiring) | A customer's unused voucher expires within 3 days | Checked every minute, once per voucher |
| [`voucher.granted`](#vouchergranted) | The chain recorded a grant, free claim or reissue | Exactly one per voucher is queued |
| [`voucher.redeemed`](#voucherredeemed) | The customer signed and the chain marked a voucher used | Exactly one per voucher is queued |
| [`activity.unrecognised`](#activityunrecognised) | A customer's account spent points, claimed a voucher or used one in a transaction OctaP didn't prepare | Queued when the chain shows it, once per transaction event |
| [`budget.low`](#budgetlow) | The issuance budget crossed one of the Owner's percentages (80% and 95% by default), or lasts the Owner's days or fewer | Checked every 5 minutes, one per crossing, at most one a day for days left |
| [`budget.issuance_unusual`](#budgetissuance_unusual) | More points went out today than the Owner's daily limit, or none for the Owner's quiet hours | Checked every 5 minutes, at most one a day, one per quiet spell |
| [`points.expiring`](#pointsexpiring) | A customer's points expire within 30 days, then within 7 | Checked every 10 minutes, once per step for the same points |
| [`license.usage_threshold`](#licenseusage_threshold) | This license month's transactions, or AI assistant tokens, reached 80% or 100% of the license's limit | Queued with the transaction, once per threshold and license month |
| [`license.expiry_notice`](#licenseexpiry_notice) | Your license is 30, 7 or 1 days from its end, entered its grace period, or expired | Checked every 15 minutes, one per step |
| [`program.provisioned` and the other program and budget changes](#program-and-budget-changes) | A change to your program's terms was applied, or was not | Queued when the worker finishes |
| [`license.activated`, `license.renewed`, `license.upgraded`](#licenseactivated-licenserenewed-and-licenseupgraded) | Your transfer paid a license order | Queued with the payment, once per order |
| [`license.payment_needs_attention`](#licensepayment_needs_attention) | A transfer for one of your orders couldn't pay it | Queued with the transfer |
| [`organization.suspension_scheduled` and the other suspension events](#organization-suspension-events) | OctaP scheduled, cancelled, applied or lifted a suspension of your organization | Queued with the change |
| [`voucher.created` and the other voucher events](#voucher-lifecycle-events) | A voucher was created, submitted, returned, activated, failed to publish, paused or archived | Queued with the change |

Queued events can still be retried, so your receiver may see the same `id` more than once.

## credits.earned

An earn is on its way to the chain. Wait for `credits.earn.confirmed` before treating the points as spendable.

| Field | Type | Description |
| --- | --- | --- |
| `transactionId` | `string` | |
| `organizationEndUserId` | `string` | |
| `purchaseAmount` | `number` | |
| `estimatedPoints` | `number` | An estimate, not the credited amount |
| `newBalance` | `number` | Confirmed balance, which doesn't include this earn yet |
| `campaignId` | `string` | Only when a campaign boosted the earn |
| `multiplierBps` | `number` | The whole boost, in basis points: `10000` (1x) for none. A campaign's and the member's level's extras add up, capped at 10x |
| `level` | `{ id, name, multiplierBps }` | Only when the member's level gave extra points |

## credits.earn.confirmed

| Field | Type | Description |
| --- | --- | --- |
| `transactionId` | `string` | |
| `organizationEndUserId` | `string` | |
| `pointsAmount` | `number` | The amount actually credited on-chain |
| `newBalance` | `number` | Confirmed balance right after this transaction |
| `blockchainDigest` | `string` | |

## credits.earn.failed

The hold was released and nothing was credited. The key stays used, so [a retry needs a new key](/guides/earn-and-reverse-points/#when-an-earn-fails).

| Field | Type | Description |
| --- | --- | --- |
| `transactionId` | `string` | |
| `organizationEndUserId` | `string` | |
| `purchaseAmount` | `number \| null` | `null` only for older transactions |
| `estimatedPoints` | `number` | The estimate that was held |
| `failureCode` | `'BUDGET_EXHAUSTED' \| 'REJECTED' \| 'CANCELLED'` | `BUDGET_EXHAUSTED`: it [waited 72 hours for budget](#creditsearnawaiting_budget) and no top-up covered it. `REJECTED`: any other definite failure, an earn that stopped waiting because the program, organization or license stopped accepting earns included. `CANCELLED`: you reversed it while it waited. |

## credits.earn.awaiting_budget

The [issuance budget](/concepts/issuance-budget/) can't cover this earn, so instead of refusing it OctaP holds it: no budget is used and no points are credited yet. The customer sees the points as pending. Once a top-up covers it, it is sent as usual, oldest first, and `credits.earn.confirmed` follows. If no top-up covers it within 72 hours, `credits.earn.failed` follows with `BUDGET_EXHAUSTED`. A retry under the same key returns the waiting earn; to cancel it (an order cancelled), [reverse it](/guides/earn-and-reverse-points/): nothing is taken back and it fails with `CANCELLED`.

It is sent when an earn is accepted that way, and when the chain refuses an earn already accepted because its budget shard ran dry. The earn's points are the ones computed when it was accepted.

| Field | Type | Description |
| --- | --- | --- |
| `transactionId` | `string` | |
| `organizationEndUserId` | `string` | |
| `purchaseAmount` | `number \| null` | |
| `estimatedPoints` | `number` | The points it will credit once sent |
| `awaitingUntil` | `string` | When it fails without a top-up: 72 hours after it was accepted |

## credits.redemption.confirmed

Has the same fields as `credits.earn.confirmed`, where `pointsAmount` is the amount debited. A paid voucher claim also carries `voucher`:

| Field | Type | Description |
| --- | --- | --- |
| `voucher.voucherOwnershipId` | `string` | The voucher this spend bought, now `AVAILABLE` |
| `voucher.expiresAt` | `string \| null` | Its final use deadline, counted from when the chain issued it. The claim response's `expiresAt` was provisional. |

## credits.reversed

Settled in the ledger immediately. A chain-confirmed original is also mirrored on-chain afterwards, which sends no separate event.

| Field | Type | Description |
| --- | --- | --- |
| `reversalTransactionId` | `string` | |
| `reversedTransactionId` | `string` | |
| `organizationEndUserId` | `string` | |
| `pointsAmount` | `number` | |
| `newBalance` | `number` | |

## voucher.granted

The customer now holds the voucher. A paid claim reports through `credits.redemption.confirmed` instead.

| Field | Type | Description |
| --- | --- | --- |
| `voucherOwnershipId` | `string` | |
| `voucherId` | `string` | |
| `organizationEndUserId` | `string` | |
| `serialCode` | `string` | |
| `status` | `string` | `AVAILABLE` |
| `expiresAt` | `string \| null` | This customer's final use deadline, counted from when the chain issued it. The grant response's `expiresAt` was provisional. `null` never expires. |
| `blockchainDigest` | `string` | |
| `reissuedFromOwnershipId` | `string` | Only for a reissue (`reissueVoucher`): the used voucher it gives back. |

## voucher.redeemed

Deliver the benefit on this event. No points move here. A paid claim already sent `credits.redemption.confirmed` for its cost.

| Field | Type | Description |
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
| `blockchainDigest` | `string` | The customer-signed transaction. Every voucher used with one signature shares it |
| `orderReference` | `string \| null` | The `orderReference` sent with `prepareVoucherUse`, or null |

Several vouchers used with one signature send one event each, with the same `blockchainDigest` and `orderReference`. Wait for every voucher of the order before you deliver its benefit.

## activity.unrecognised

A customer's account spent points, claimed a voucher or used one in a transaction that OctaP didn't prepare. Only the customer's own key can sign one, so someone got the customer to sign it outside your checkout. OctaP records it, takes it off the balance the way the chain did, and gives back what was taken on its own: the points, or a new copy of the voucher. Don't deliver a benefit for it. Your Owner and OctaP's System Admins are told as well.

| Field | Type | Description |
| --- | --- | --- |
| `unrecognisedActivityId` | `string` | |
| `kind` | `'SPEND' \| 'CLAIM' \| 'USE'` | |
| `organizationEndUserId` | `string` | |
| `pointsAmount` | `number` | Points taken; `0` for a `USE` |
| `voucherOwnershipId` | `string \| null` | The voucher copy that was used (`USE`) |
| `digest` | `string` | The transaction that did it |
| `sender` | `string` | The address that signed it: the customer's own |
| `gasOwner` | `string \| null` | The address that paid for the transaction: whoever submitted it. Null if it couldn't be read |

## voucher.member_expired

A customer's voucher reached its own deadline (`expiresAt`) unused. It is `EXPIRED` and can no longer be used. It arrives once, within about a minute of the deadline, or sooner if the voucher is read first.

| Field | Type | Description |
| --- | --- | --- |
| `voucherOwnershipId` | `string` | |
| `voucherId` | `string` | |
| `organizationEndUserId` | `string` | |
| `serialCode` | `string` | |
| `status` | `string` | `EXPIRED` |
| `expiresAt` | `string \| null` | The deadline that passed |

## voucher.member_expiring

A reminder: a customer's voucher is unused and expires within 3 days. It arrives once per voucher. If it is still unused at `expiresAt`, `voucher.member_expired` follows.

| Field | Type | Description |
| --- | --- | --- |
| `voucherOwnershipId` | `string` | |
| `voucherId` | `string` | |
| `organizationEndUserId` | `string` | |
| `serialCode` | `string` | |
| `expiresAt` | `string` | The deadline coming up |

## credits.redemption.failed

A spend of points, at checkout or for a paid voucher claim, will never be confirmed. Its hold was released, so the points are spendable again, and nothing was debited. A paid claim's voucher goes back to the stock.

| Field | Type | Description |
| --- | --- | --- |
| `transactionId` | `string` | |
| `organizationEndUserId` | `string` | |
| `pointsAmount` | `number` | The points that were held, now back in the balance |
| `failureCode` | `'REJECTED' \| 'NOT_SIGNED'` | `REJECTED`: the chain refused the customer-signed transaction. `NOT_SIGNED`: the customer never signed it, and its hold ran out. |

## member.created

A customer joined your program for the first time, by signing in to it. Signing in again sends nothing.

| Field | Type | Description |
| --- | --- | --- |
| `organizationEndUserId` | `string` | |
| `phoneShared` | `boolean` | Whether the customer agreed to share their phone number with you as they joined |
| `joinedAt` | `string` | |

## membership.level.changed

A customer's membership level changed. It arrives once per change, never for a check that keeps the customer where they are, and not while levels are off. Use it to congratulate the customer or update your own records.

| Field | Type | Description |
| --- | --- | --- |
| `organizationEndUserId` | `string` | |
| `from` | `{ id, name, multiplierBps } \| null` | The level before; `null` for none |
| `to` | `{ id, name, multiplierBps } \| null` | The level now; `null` for none |
| `direction` | `'UP' \| 'DOWN'` | By the order of your levels |
| `cause` | `string` | `MOVED_UP` or `MOVED_DOWN` by OctaP's rules, `SET_BY_OWNER` or `SET_BY_SERVER` when set directly, `LEVEL_REMOVED` when the Owner removed the customer's level |
| `reversedTransactionId` | `string \| null` | The refunded earn, when a refund lowered the level |

## membership.settings.changed

An Owner saved the membership settings. Customers it moves each get their own `membership.level.changed`: right away for a removed level, and after OctaP checks them again when the rules changed.

| Field | Type | Description |
| --- | --- | --- |
| `mode` | `'OFF' \| 'OCTAP' \| 'OWN_CODE'` | |
| `rule` | `string \| null` | |
| `downgrade` | `string` | |
| `levels` | `{ id, name, target, multiplierBps }[]` | Lowest first |
| `removedLevelIds` | `string[]` | The levels this save removed |

## budget.low

Your [issuance budget](/concepts/issuance-budget/) is running low. [Top up](/concepts/issuance-budget/#top-up) before earns start waiting for budget. The Owner chooses when it is sent (Settings, Program, Budget alerts): up to five percentages of the budget used, 80 and 95 by default, and a number of days left, 14 by default. Each percentage alerts once per crossing; a top-up that brings usage back under it lets it alert again. Days left alert at most once a day, judged at the last 30 days' pace. Nothing is sent before the program's first earn.

| Field | Type | Description |
| --- | --- | --- |
| `trigger` | `'USED_PERCENT' \| 'DAYS_LEFT'` | Which alert it is |
| `threshold` | `number` | The highest of the Owner's percentages used now, 0 for none (1–99) |
| `remaining` | `number` | Points left across all shards |
| `capacity` | `number` | Initial budget plus every applied top-up |
| `daysLeft` | `number \| null` | How many days the budget lasts at the last 30 days' pace; `null` with no earns in that time |
| `daysLeftThreshold` | `number \| null` | The Owner's days; `null` when that alert is off |
| `awaitingEarns` | `number` | Earns [waiting for budget](#creditsearnawaiting_budget) now |
| `awaitingPoints` | `number` | Their points |

## budget.issuance_unusual

Points went out in a way the Owner asked to hear about: more than the Owner's daily limit since midnight in your organization's time zone (`DAILY_ABOVE`), or none for the Owner's quiet hours (`NO_EARNS`). Both are off until the Owner sets them. A busy day can be a leaked API key or a faulty integration; a quiet spell can be a store that stopped sending earns.

| Field | Type | Description |
| --- | --- | --- |
| `trigger` | `'DAILY_ABOVE' \| 'NO_EARNS'` | |
| `points` | `number` | Points issued today; `0` for `NO_EARNS` |
| `threshold` | `number` | The Owner's daily points, or quiet hours |
| `date` | `string` | Your organization's day, `YYYY-MM-DD` |
| `lastEarnAt` | `string \| null` | When the last earn was accepted |

## points.expiring

A reminder for your customer: points of theirs expire soon. It arrives when points first fall within 30 days of their expiry (`daysBefore: 30`), then within 7 (`7`). Points first seen within 7 days get only the 7-day one, and the same points never get the same step twice. Use it to tell the customer, for example by email.

| Field | Type | Description |
| --- | --- | --- |
| `organizationEndUserId` | `string` | |
| `points` | `number` | Their points that reached this step |
| `expiresAt` | `string` | When the first of them expire |
| `daysBefore` | `30 \| 7` | |

## license.usage_threshold

Your organization's transactions this license month (earns, POS redemptions and paid voucher claims) reached 80% or 100% of what its license allows. Past 100% they keep going until 110%, then each is refused with 402 `LICENSE_LIMIT_REACHED` until the next license month starts at `periodEnd`. Upgrade the license to raise the limit.

With `limit: 'assistantTokensMonthly'`, it is the console Assistant's AI tokens instead: at 100% new questions are refused with 402 until `periodEnd`.

| Field | Type | Description |
| --- | --- | --- |
| `limit` | `'transactionsMonthly' \| 'assistantTokensMonthly'` | The limit it is about |
| `threshold` | `80 \| 100` | The percentage reached |
| `used` | `number` | Transactions (or AI tokens) counted this license month, this one included |
| `allowed` | `number` | The license's monthly limit |
| `periodStart` | `string` | When this license month started |
| `periodEnd` | `string` | When it ends and the count starts again |

## license.expiry_notice

Your organization's license reached a step of its end. Renew it before `graceEndsAt`.

| `stage` | When | What still works |
| --- | --- | --- |
| `DAYS_30`, `DAYS_7`, `DAYS_1` | 30, 7 or 1 days before `endsAt`. A reminder longer than the license itself is skipped (a 14-day trial gets `DAYS_7` and `DAYS_1`) | Everything |
| `GRACE` | `endsAt` has passed | Everything, for 7 more days |
| `EXPIRED` | `graceEndsAt` has passed | Everything except new transactions: earns, POS redemptions and paid voucher claims answer 402 `LICENSE_EXPIRED`. Confirmations, reversals, balances and vouchers customers already hold keep working |

Each step is sent once. A license that was already renewed sends nothing more, unless the next license lacks some of its features: then the 30, 7 and 1 days reminders still come, with `featuresLost`, but never `GRACE` or `EXPIRED`, since the next license starts on time. If several steps passed while nothing was checked, only the current one is sent. Renewing extends from `endsAt`, so renewing early loses no day.

| Field | Type | Description |
| --- | --- | --- |
| `licenseId` | `string` | |
| `stage` | `'DAYS_30' \| 'DAYS_7' \| 'DAYS_1' \| 'GRACE' \| 'EXPIRED'` | |
| `tier` | `string` | `TRIAL`, `STARTER`, `GROWTH` or `ENTERPRISE` |
| `planName` | `string` | |
| `endsAt` | `string` | |
| `graceEndsAt` | `string` | When new transactions stop |
| `daysLeft` | `number` | Whole days until `endsAt`, 0 once it has passed |
| `featuresLost` | `string[]` | The features of this license that the next one lacks: they stop when it starts. `[]` without a next license |
| `nextPlanName` | `string | null` | The plan of the license that follows this one, or `null` when none does yet |

## Program and budget changes

Your program's terms are yours to choose, and your Owner makes each change in the console. Only setting up the program waits for an OctaP System Admin's approval. A top-up within the budget cap and a change to the earn rate or the rules apply without review. A worker puts each change on the chain, and these events report how it ended. A budget cap change involves no chain transaction, so it sends none of them.

| Event | Sent when | Fields |
| --- | --- | --- |
| `program.provisioned` | Your program is live and earns can start | `changeRequestId`, `earnBps`, `pointValueVnd`, `expiryMonths` (null: never, or set in days), `expiryDays` (only for a program set in days), `initialBudget` |
| `program.provision.failed` | The program was not set up | `changeRequestId`, `outcome`, `reason` |
| `program.earn_rate.changed` | New earns use the new rate | `changeRequestId`, `earnBps`, `previousEarnBps`, `policyVersion` |
| `program.earn_rate.failed` | The rate was not changed | `changeRequestId`, `earnBps`, `outcome`, `reason` |
| `budget.topped_up` | `amount` points were added to the issuance budget | `changeRequestId`, `amount` |
| `budget.top_up.failed` | The top-up was not applied | `changeRequestId`, `amount`, `outcome`, `reason` |
| `program.rules.scheduled` | Your Owner announced a change that gives members less; it applies at `effectiveAt`, the program's notice period (30–90 days) later | `rules`: the whole rules version it leads to (`version`, `change`, `earnBps`, `pointValueVnd`, `expiryMonths`, `expiryDays`, `noticeDays`, `announcedAt`, `effectiveAt`, `favourable`) |
| `program.rules.changed` | A version of your rules took effect: at once for a change good for members, on its date for one announced earlier | `rules`, as above |
| `program.rules.failed` | A % back or expiry change could not be put on the chain | `version`, `change`, `outcome`, `reason` |

`outcome` is `FAILED` when nothing reached the chain, so your Owner can request it again. It is `UNKNOWN` when the change may have reached the chain: OctaP never retries it, an operator checks the chain, and no other change of the same kind is accepted until then. `changeRequestId` is null only for a change made before requests carried it, or one the worker applied on its date.

Use `program.rules.scheduled` to tell your customers ahead, for example "From 9 Jan 2027, 1 point = 5 ₫". `GET /v1/credits/program/rules` (`getProgramRules()` in `@octap/sdk`) returns the same versions at any time.

## license.activated, license.renewed and license.upgraded

A bank transfer paid one of your license orders. `license.renewed` when the new license follows one still in force (active or in grace): it starts at that license's `endsAt`, so no day is lost. `license.activated` when none was in force: it starts when the money arrived. `license.upgraded` when the plan is a higher tier than the license in force: it starts at once, and what the old license (and any renewal queued after it) had left is added as `bonusDays` of the new plan.

| Field | Type | Description |
| --- | --- | --- |
| `licenseId` | `string` | The license the payment granted |
| `orderId` | `string` | |
| `paymentCode` | `string` | The `OCTAP…` code in the transfer content |
| `tier` | `string` | |
| `planName` | `string` | |
| `termMonths` | `number` | |
| `amountVnd` | `number` | The order's amount |
| `overpaidVnd` | `number` | What came in above it, to be refunded; `0` when exact |
| `startsAt` | `string` | |
| `endsAt` | `string` | |
| `bonusDays` | `number` | `license.upgraded`: the days added for what the replaced licenses had left; `0` otherwise |

## license.payment_needs_attention

A transfer carried one of your orders' codes but couldn't pay it, so no license was granted. OctaP reviews it and contacts you; nothing is lost.

| Field | Type | Description |
| --- | --- | --- |
| `transferId` | `string` | |
| `orderId` | `string` | |
| `paymentCode` | `string` | |
| `reason` | `'UNDERPAID' \| 'ORDER_EXPIRED' \| 'ORDER_CANCELED' \| 'ORDER_ALREADY_PAID'` | Too little; the order's 24 hours had passed; it was canceled; or it was already paid |
| `receivedVnd` | `number` | |
| `expectedVnd` | `number` | The order's amount |
## Organization suspension events

OctaP may suspend an organization: an unpaid license, a broken rule, suspected fraud, a security incident or a legal request. It usually gives notice first, 7 days unless it says otherwise; it suspends at once only for fraud, a security incident or a legal request. While suspended, your API keys answer 403 with `code: ORGANIZATION_SUSPENDED`, and your customers can't earn or redeem with you. Webhooks keep coming.

| Event | Sent when |
| --- | --- |
| `organization.suspension_scheduled` | OctaP will suspend your organization at `effectiveAt`. Until then everything works |
| `organization.suspension_cancelled` | The suspension scheduled won't happen |
| `organization.suspended` | Your organization is suspended, at once or once the notice ran out |
| `organization.reinstated` | The suspension was lifted: your keys work again |

| Field | Type | Description |
| --- | --- | --- |
| `changeRequestId` | `string` | Every event |
| `effectiveAt` | `string` | `organization.suspension_scheduled`: when it takes effect |
| `suspendedAt` | `string` | `organization.suspended` |
| `notice` | `string \| null` | Scheduled and suspended: what OctaP wrote for your team, or null |
| `contactEmail` | `string \| null` | Scheduled and suspended: where to write if you think it is a mistake |

## Voucher lifecycle events

`voucher.created`, `voucher.submitted`, `voucher.returned`, `voucher.activated`, `voucher.publish.failed`, `voucher.paused`, `voucher.archived` and `voucher.expired` keep your catalog in step with OctaP. Each one is queued in the same database transaction as the change it reports. Each carries the voucher as it is right after that change:

| Field | Type | Description |
| --- | --- | --- |
| `voucherId` | `string` | |
| `code` | `string` | |
| `title` | `string` | |
| `batchId` | `string \| null` | The batch it was created or last imported in |
| `status` | `string` | `DRAFT`, `PENDING_APPROVAL`, `ACTIVE`, `PAUSED`, `ARCHIVED`, … |
| `publishStatus` | `string` | `NOT_PUBLISHED`, `PUBLISHING`, `PUBLISHED` or `FAILED` |
| `suiTermsId` | `string \| null` | The on-chain terms, once published |
| `createdBy` | `{ type: 'USER' \| 'API_CREDENTIAL'; id: string } \| null` | |
| `activatedBy` | `{ type: 'USER' \| 'API_CREDENTIAL'; id: string } \| null` | Whoever activated it, or the Owner who approved it |
| `activatedAt` | `string \| null` | |
| `updatedAt` | `string` | |

| Event | Sent when |
| --- | --- |
| `voucher.created` | A voucher was created on its own or by a batch, or an archived code was imported again. Created as `ACTIVE`, it is followed by `voucher.submitted`, or by `voucher.activated` once published. |
| `voucher.submitted` | An activation is waiting for an Owner, because your organization requires approval. Also carries `approvalRequestId` and `submittedBy`. |
| `voucher.returned` | A submission was rejected or withdrawn, and the voucher is back to `DRAFT`. Also carries `approvalRequestId`, `outcome` (`REJECTED` or `WITHDRAWN`), `reason` and `reviewedById`. |
| `voucher.activated` | The voucher is `ACTIVE` and customers can claim it: the chain confirmed its terms, or a paused voucher was resumed. Start selling on this event, not on the activate response. |
| `voucher.publish.failed` | Its terms never reached the chain. Fix the voucher and activate it again. |
| `voucher.paused` | An Owner or an API key paused it. Claims stop. |
| `voucher.archived` | Its batch was archived before it went live. It can't be used any more. |
| `voucher.expired` | Its claim window (`expiresAt`) closed while it was live, paused or sold out, or the Owner ended it early: then `endedEarly` says when and who (`{ endedAt, endedBy }`), otherwise it is `null`. It is `EXPIRED`: nobody can claim it, and it can't be paused or resumed. Vouchers customers already hold keep their own deadline (`voucher.member_expired`); ending early may refund unused ones bought with points, each with its own `credits.reversed`. |

An approval sends no event of its own: publishing starts, and `voucher.activated` or `voucher.publish.failed` follows. A voucher paused while publishing stays paused once published, so it sends `voucher.activated` only when it is resumed. Running out of supply sends no event. Expiry events arrive within about a minute of the deadline.
