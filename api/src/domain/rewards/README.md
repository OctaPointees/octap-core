# Rewards domain

Merchant vouchers: create, publish, list, edit, claim with points, grant, and use with the customer's signature.

A voucher is a merchant's promise recorded for one customer. OctaP does not define what a voucher looks like: the form and the channel are the merchant's. The chain holds what was promised, who holds it, and whether it was used.

- `rewards.service.ts`: voucher use cases. `createVoucher`/`updateVoucher` take an optional `tx` to join a caller's transaction.
- `console-rewards.service.ts`: the catalog from the console session (OCT-236). Owner or Business Developer reads and writes drafts, checked in the same transaction as the write; only the Owner pauses or changes a published voucher. A console create is always a `DRAFT`, activated with a separate PATCH, and requires `pointsCost`. Every check holds the organization FOR SHARE, because a claim locks the voucher first and the organization second.

## Optional approval (OCT-59)

An Owner can require approval with `PATCH /v1/console/organizations/:id/settings { voucherApprovalRequired: true }` (off by default). Owners never need approval.

| Who | Approval off | Approval on |
|---|---|---|
| Owner | Activates | Activates; approves or rejects what is waiting |
| Business Developer | Activates a draft | `POST …/vouchers/:id/submit`; `…/withdraw` takes it back |
| API key asking for `ACTIVE` (create or PATCH) | Publishes | `PENDING_APPROVAL`, submitted by the key |

- `PENDING_APPROVAL` vouchers cannot be edited, claimed or activated. `approve` (Owner) starts publishing exactly as activating does, after the same checks made again then (24 hours of use left, a program configured); `reject { reason }` (Owner, 1–500 characters) and `withdraw` (Owner or Business Developer) return it to `DRAFT`.
- Resuming a voucher that was already published needs no approval: its terms on-chain cannot change.
- Turning approval off leaves vouchers already waiting as they are; they are still decided the same way.
- Each request is a row of `voucher_approval_requests` (submitter is a user or an API key, at most one PENDING per voucher, RLS by organization). List and detail return the latest as `approval`.
- The repository reads the setting after the voucher's lock, FOR SHARE, the order a claim takes them; changing it locks the organization FOR UPDATE, so a write in progress finishes under the old value.
- A submission sends `voucher.submitted`; a rejection or withdrawal sends `voucher.returned` (OCT-325, see the webhooks README).

## Voucher batches (OCT-303)

Many vouchers created as one batch, always as `DRAFT`, reviewed, then activated, paused, resumed or archived together. With an API key (`write` to change, `read` to look): `POST|GET /v1/rewards/voucher-batches`, `GET …/:batchId`, `POST …/:batchId/activate|pause|resume|archive`. In the console, the same under `/v1/console/organizations/:id/voucher-batches`. As for a single voucher, pausing and resuming are the Owner's (and an API key's), never a Business Developer's.

| Action | Owner (console) | Business Developer (console) | API key |
|---|---|---|---|
| create (`name?`, `dryRun`), list, detail, archive | ✅ | ✅ | ✅ (`write` / `read`) |
| activate | ✅ publishes, and **approves** what waits for approval | ✅ publishes; queued while approval is required | ✅ the same as a Developer |
| pause, resume | ✅ | ❌ 403 | ✅ |

There is no batch approve or reject: an Owner is the approver (OCT-59), so the Owner's activation of a reviewed batch is its approval. Rejecting with a reason stays per voucher, and archiving rejects the whole batch.

```
 preview (dryRun) → create batch (DRAFT) → edit (PATCH, as usual) → activate batch   or   archive batch
```

- `voucher-batch.ts`: request and item checks, normalization and comparison (pure, unit-tested). `voucher-batch.service.ts`: the use cases, shared by both route sets. `ConsoleVoucherBatchService` (in `console-rewards.service.ts`): the console's access checks.
- **Create:** 1 to `VOUCHER_BATCH_MAX_ITEMS` (100) items, each `createVoucher`'s fields without `status`. A bad request (no items, too many, not an object) is a 400. Each item is otherwise checked first (`checkBatchItems`: a bad one becomes its own `error`, before the database), then written in one transaction with a savepoint per item, in `code` order (two batches touching the same codes lock them in the same order). Nothing in the write is expected to throw; if something does, the whole call fails and nothing is written. `dryRun` reads and classifies, writes nothing. No batch row is kept when no item landed in it.
- **Per item**, by `code` (unique per organization):

  | Voucher holding the `code` | Same values | Other values |
  |---|---|---|
  | none | `created` | `created` |
  | published, publishing or waiting for approval | `unchanged` | `conflict` (kept) |
  | DRAFT of an open batch, or created on its own | `unchanged` | `conflict` (kept) |
  | `ARCHIVED` (from an archived batch) | `unchanged`, back to `DRAFT` in this batch | `replaced`, back to `DRAFT` in this batch |

  `error` (`INVALID` with the `field`, or `DUPLICATE_IN_BATCH` for a code used twice in one request) writes nothing. Values are compared after normalizing both sides: a missing field is its default, dates as instants, `discountValue` as an amount (`"20"` = `"20.00"`), `terms` and `metadata` with sorted keys. `conflict` and `replaced` list `differences: [{ field, stored, sent }]`. A concurrent insert of the same code is classified the same way, never a 500.
- **Activate:** the program check is made once (422 for the whole call); an archived batch is a 409. Then each voucher, in its own savepoint, with the checks of a single activation made now: `publishing`, `pendingApproval` (approval required and the caller is not an Owner, OCT-59: a Business Developer's batch activation is its submission), `skipped` (already published or publishing, or waiting when the caller isn't an Owner: calling it again is safe) or `failed` with a `reason` (under 24 hours left, no supply). For an **Owner**, a voucher waiting for approval is approved the way `reviewVoucher` approves one (request `APPROVED`, reviewer the Owner; the 24-hour check made now; then publishing). The batch row is locked first, so an archive cannot race it. The worker publishes a few vouchers per poll (`CHAIN_SUBMIT_BATCH_SIZE`), so a 100-voucher batch takes minutes to be live.
- **Pause / resume a batch:** through `updateVoucher`, so each voucher gets the rules of pausing or resuming it alone. Pausing takes `ACTIVE` vouchers and ones still publishing (they stay paused once live); resuming takes `PAUSED` ones already published, and needs no approval. Others are `skipped`. A voucher paused while publishing whose publish then failed (`PAUSED` + `FAILED`) never went live: activating the batch publishes it again and keeps it paused, and archiving archives it. It works on an archived batch too: archiving doesn't stop claims.
- Every batch action runs on the batch's vouchers in `code` order, each in its own savepoint after locking the batch row (`eachBatchVoucher`), and returns `VoucherBatchActionResponse`: the batch, then each voucher's `outcome` (`publishing`, `pendingApproval`, `paused`, `resumed`, `archived`, `skipped`, `failed` with a `reason`) with its `status` after the action.
- **Archive:** one-way (no un-archive). The batch is hidden from `GET` unless `?includeArchived=true` and can't be activated. Each of its vouchers that never went live becomes **`ARCHIVED`**: a draft (or one paused while its publish failed) directly; one waiting for approval once its request is `WITHDRAWN` ("Batch archived", reviewer the user who archived it, `null` for an API key). An `ARCHIVED` voucher refuses PATCH and submit (409); claim and approve already need `ACTIVE` / `PENDING_APPROVAL`. Its only way back is a re-import of its code (`unchanged` or `replaced`, as `DRAFT` in the new batch). Vouchers that are publishing or live are `skipped`: archiving doesn't stop claims, pausing does. Archiving again only reports.
- `voucher_import_batches` (optional `name`, up to 120 characters, trimmed, not unique; source `CONSOLE`/`API`, created by a user or an API key, `archived_at`, RLS by organization); `vouchers.import_batch_id` is a composite key with `organization_id`, so a voucher can only belong to a batch of its own organization. `VoucherDto.batchId` shows it.
- `voucher-use.service.ts`: customer-signed use: prepare with an API key, finalize with the customer's signature.
- `voucher-terms.ts`: the canonical bytes frozen on-chain as a voucher's promise.
- `voucher-validation.ts`: runtime create/edit validation; merged edits are validated while the voucher row is locked.
- `rewards.module.ts`: Nest provider composition.

Persistence is `infra/db/repositories/rewards.repository.ts`; HTTP is `api/rest/rewards.controller.ts` and `api/rest/voucher-batches.controller.ts` (API key), `api/rest/console-rewards.controller.ts` and `api/rest/console-voucher-batches.controller.ts` (console session).
Every repository method runs under an organization's RLS context (`withTenant`), so Postgres hides other organizations' `vouchers` and `voucher_ownerships`. Request paths pass the authenticated organization (`findVoucherById(organizationId, id)`, …); only worker and indexer callbacks that start from an id read that row's organization first. The organization and member check of a claim or use runs as the connection's own role at its usual point (`asOwnRole`), since the tenant role cannot read `organizations` (OCT-289).

## Campaigns (OCT-340)

A campaign is a named, time-boxed promotion (`campaigns`): an earn boost (`multiplierBps`, 1x–10x,
or none), a group of vouchers, or both. The Owner and a Business Developer create one as `DRAFT`;
only the Owner activates it (its approval, recording `approvedByUserId`), pauses, resumes, ends or
archives it (`campaigns.repository.ts`'s transitions). A create that leaves `startsAt` out starts when
Core creates it, so a saved campaign always has both ends of its window. How an earn uses it is
`domain/credits/campaign-boost.ts`.

A campaign whose `endsAt` has passed becomes `ENDED` by itself (OCT-343), with a `campaign.ended`
audit row from the system (`reason: 'window_ended'`). `CampaignCloseWorker` sweeps every
organization at start and every `CAMPAIGN_CLOSE_SWEEP_INTERVAL_MS` (60 s by default), and every
campaign read (list and detail, console and API key) first closes that organization's due campaigns
(`CampaignsRepository.closeDueFor`), unless another transaction holds the row (an earn's share
lock, an Owner's transition): then the read can still return `ACTIVE`, with `earnBoostLive: false`,
and the next read or sweep closes it. Anything that acts on a campaign (an earn, a new voucher,
activating its vouchers) checks `endsAt` itself, so none of them relies on the close having run.
Both skip rows another transaction holds and repeat the status condition in the update, like voucher
expiry. An earn checks `endsAt` itself, so it never waits on either. A `DRAFT` past its window stays
`DRAFT`: it can't be activated, only archived. Pausing a campaign whose window is over is refused.

A voucher joins a campaign when it is created, never later: `campaignId` on a single create, or on a
batch (`CreateVoucherBatchRequest.campaignId`), which stamps every voucher the batch creates or
brings back from `ARCHIVED`, in the same transaction. `importBatchId` is unchanged: the batch and the
campaign are two separate groupings. An `ENDED` or `ARCHIVED` campaign takes no new vouchers. The
campaign's bulk voucher actions (`…/campaigns/:id/vouchers/activate|pause|resume|archive`) are the
batch ones: one loop (`RewardsRepository.eachVoucherWhere`) over the campaign's vouchers instead of
the batch's, with the same rules per voucher. Console only: `ConsoleCampaignsService`,
`api/rest/console-campaigns.controller.ts`.

None of a campaign's vouchers goes live once the campaign is `ENDED`, `ARCHIVED` or over
(`RewardsRepository.refuseClosedCampaign`): activating one alone or in a batch, submitting it for
approval and approving it are a 409, as the campaign's own `vouchers/activate` is. A voucher already
published keeps its own dates, so pausing and resuming it are unchanged.

## What lives where

| What | Source of truth | PostgreSQL's part |
| --- | --- | --- |
| Terms, price, validity | Frozen `voucher_terms::VoucherTerms` | Copy on `vouchers`, for search and display |
| One customer's voucher and its status | A record in that member's `CreditAccount` | `voucher_ownerships`, a projection |
| Catalog stock, drafts, pausing new claims | `vouchers` | Itself |
| Serial codes | `voucher_ownerships` | A lookup, never proof of anything |

## What OctaP guarantees, and what it can't

OctaP runs the whole voucher lifecycle: catalog, stock, claims, grants and use all go through its API, so a merchant needs no voucher database of its own. The merchant decides the offer, shows the catalog in its own channels and layout, and applies the benefit at checkout from `discountType`, `discountValue` and the conditions in `terms`.

Every point a customer spends is tied to what it bought, and the customer agrees to that by signing. A voucher claim is tied to its frozen terms. A POS redemption is tied to the order and discount hashed into its reference (`posRedemptionReference`). A voucher also stays usable for at least 24 hours after it is claimed or granted, counted from its own deadline (see Validity).

The chain can't make a merchant deliver an off-chain benefit. If a merchant refuses a valid voucher, or gets the customer's signature on `use_voucher` and then withholds the discount, the chain is the evidence for the dispute. Resolving it is OctaP policy; cancelling an unused voucher refunds its points. Core also holds each program's `IssuerCap`, so customers trust OctaP not to grant, cancel or reverse on its own. Each of those is a public on-chain event.

## Publishing

A voucher is `ACTIVE` only once the chain holds its terms. Asking for `ACTIVE` sets `publishStatus: PUBLISHING`, snapshots the current refund policy into the voucher, and queues `VOUCHER_TERMS_PUBLISH` for the worker. On success the voucher becomes `PUBLISHED` and `ACTIVE`; a voucher paused meanwhile stays paused. On failure it becomes `FAILED`, can be edited, and can be activated again.

From `PUBLISHING` on, `code`, `title`, `description`, `pointsCost`, `discountType`, `discountValue`, `terms`, `startsAt`, `expiresAt` and `validForDays` cannot change, because they are the promise. A different offer is a new voucher. Supply, `perMemberLimit`, metadata and pausing stay editable.

`terms` is the merchant's own free-form object, which replaces `discountType` when the benefit fits no OctaP type. `buildVoucherTermsBytes` stores it with the other fields as canonical JSON, at most 8192 bytes. It is public on-chain, so it must hold no personal data.

## Validity

`startsAt`/`expiresAt` are the claim window. Without `validForDays`, `expiresAt` is also when every customer's voucher expires. With `validForDays` (1 to 3650, OCT-291), each customer's voucher is usable that many days from when it was issued to them, capped by `expiresAt`: `min(issued + validForDays, expiresAt)`. A welcome voucher open all year with `validForDays: 14` gives a customer who joins on 3 March until 17 March, and one who joins on 20 August until 3 September.

The chain holds it as `VoucherTerms.use_duration_ms` and checks `use_voucher` against the record's own `issued_at_ms` (`voucher_terms::use_deadline_ms`). In PostgreSQL each customer's deadline is `voucher_ownerships.expires_at`, computed by `voucherUseDeadline` (`@octap/contracts`). It is set provisionally when the voucher is reserved, and set again when the voucher becomes AVAILABLE, from the `issued_at_ms` that `VoucherGranted` / `VoucherClaimed` carry (`voucherIssuedAt`). Every confirming path reads it from the chain, whether the worker, the reconciler, POS finalize or the indexer, so the two deadlines match however late Core confirms. For a paid claim the chain issues the voucher when the customer signs, up to 30 minutes after the reservation, so the signing wait never shortens the customer's time. The final deadline goes out as `expiresAt` on `voucher.granted`, or as `voucher.expiresAt` on a paid claim's `credits.redemption.confirmed`; the claim or grant response only had the provisional one. The use check, refunds and member voucher lists all read `voucher_ownerships.expires_at`. Issuing still needs 24 hours of use left: `min(now + validForDays, expiresAt) - now`, which with `validForDays ≥ 1` is the same check on `expiresAt` as before.

## Issuing

Paid claims reuse the customer-signed pipeline under their own durable command type, `VOUCHER_CLAIM_RESERVE`, calling `credit_account::claim_voucher`. Move takes the price from the frozen terms, debits points, and records the voucher in one transaction. It still emits `CreditRedeemed` under the same reference, so the indexer and reversal paths are the ones POS uses.

A free claim and `POST /v1/rewards/vouchers/:id/grant` use `VOUCHER_GRANT`: the worker calls `grant_voucher` with the `IssuerCap`, opening the member's account first if needed. The customer spends nothing, so no customer signature is needed. The voucher stays RESERVED until the chain confirms, and `voucher.granted` reports it. A failed grant cancels the voucher and returns its unit.

## Using

Only the customer can mark a voucher used:

1. `POST /v1/rewards/vouchers/use` takes the serial and an idempotency key, and returns bytes. It accepts `VOUCHER_USE_RESERVE` and marks nothing used.
2. The customer's device signs, and `POST /v1/rewards/vouchers/use/finalize` sends it. The route is public: the signature is the authorization.
3. On the chain's verdict `credit_account::use_voucher` has run. The voucher becomes REDEEMED and `voucher.redeemed` is queued. Deliver the benefit on that event.

Exactly one AVAILABLE -> REDEEMED transition queues the webhook, whichever of finalize, the reconciler or the indexer gets there first. The indexer also applies a use with no command behind it: the customer signed it and the chain recorded it.

`serialCodes` (1–5) uses several of one customer's vouchers on one order with one signature (OCT-218). One `VOUCHER_USE_RESERVE` command covers all of them (`voucherOwnershipIds` in its payload, `voucherOwnershipId` for one, as before), and one transaction holds one `use_voucher` call per voucher, so the chain marks all of them used or none. Serials are resolved and locked in `serialCode` order, so two requests sharing a voucher queue up instead of deadlocking. If any voucher can't be used, or they belong to different customers, nothing is accepted and the error names the serial. Finalize, the reconciler and the indexer confirm each voucher from the one digest, and each queues its own `voucher.redeemed`, carrying the shared digest and the request's `orderReference`. `orderReference` is the merchant's, stays off-chain, and takes part in the idempotency check. How vouchers combine and the discount stay with the merchant.

A new key replaces an unsigned use, and frees every voucher it held, so a customer who declined can be asked again. The business can also end it at once with `POST /v1/rewards/vouchers/use/cancel` `{ idempotencyKey }` (role gaps, Hiếu 2026-12-21): taken only while its command is PENDING with no recorded digest, under the command's row lock, so a finalize after it is refused before anything is sent; a 409 once the customer signed; cancelling again answers the same. Otherwise the reconciler ends it after 30 minutes. Either way the voucher stays AVAILABLE. A failed Enoki execute keeps its digest, so that voucher waits for the reconciler until the transaction's expiration epoch passes. A voucher's serial is a lookup key: knowing it does not let anyone use the voucher.

## Paid claim details

`POST /v1/rewards/vouchers/:id/claim` requires a stable idempotency key for a paid reward. In one PostgreSQL transaction it locks catalog stock and the member balance, creates a PENDING REDEEM, holds points in `pendingRedemption`, reserves supply and creates a RESERVED ownership. It does not debit `confirmedBalance`, consume live buckets or emit a confirmation webhook yet. The response includes `transactionId`, `pointsCost`, `pointsDeducted: 0`, `digest` and `transactionBytes` for the customer's zkLogin/Enoki session to sign. Free rewards have nothing to sign; see Issuing.

The customer's device sends `{ digest, signature }` to the existing public `POST /v1/credits/redeem/finalize` endpoint. Only the customer's chain-verified signature authorizes spending; merchant keys stay on trusted servers. A successful chain verdict, indexer event, or digest reconciliation atomically debits the point projection, consumes buckets, releases the point hold and activates the ownership. The existing `credits.redemption.confirmed` outbox event includes the chain digest. A RESERVED serial cannot be redeemed. `GET /v1/rewards/claims/:ownershipId` reads the tenant-scoped persisted state after asynchronous recovery; retrying claim also returns its current state.

The chain reference is `voucher-claim-<ownershipId>`, allowing the existing indexer and `reverse_redeem` path to match the claim.

### Reversing a claim

A merchant reverses a paid claim through `POST /v1/credits/transactions/:transactionId/reverse` on its REDEEM transaction. Refund eligibility uses the immutable policy snapshot taken when the coupon was claimed. With the default policy, the points and coupon move together:

| Coupon when reversed | Result |
| --- | --- |
| RESERVED | Not reversible: the transaction is still PENDING. Failure or abandonment releases it instead. |
| AVAILABLE, not past its expiry | The coupon is CANCELLED, its unit returns to the catalog (a DEPLETED voucher becomes ACTIVE again) and the points are refunded, in one transaction. The worker mirrors it with `cancel_voucher`. |
| Any, with a use in flight | 409. The customer may already have signed it, so the refund waits until the use settles. |
| REDEEMED | 409. The benefit was delivered, so nothing changes. To compensate the member, issue an earn with its own reason. |
| EXPIRED, or AVAILABLE past its expiry | 409. The benefit lapsed under the voucher's terms; same as REDEEMED. |

The reversal locks the voucher row before cancelling the coupon, as redemption does, so a coupon used at checkout while it is being reversed ends up either REDEEMED with the points kept or CANCELLED with the points refunded, never both. Configured policies may also allow refunds of redeemed or expired coupons; any `write` credential may then make them, since the policy is the only gate. These preserve REDEEMED/EXPIRED and never replenish stock. Free claims have no REDEEM transaction and so cannot be reversed. Existing reversal limitations documented in the roadmap still apply.

On-chain, an unused voucher is refunded with `cancel_voucher`, which cancels it and refunds its points together. `reverse_redeem` refuses one. A used voucher's policy-allowed refund goes through `reverse_redeem` and stays used. A granted voucher cannot be cancelled by anyone: nothing was paid, so the issuer has nothing to return.

Definitive chain failure cancels the ownership and releases stock and points together. An unsigned claim is abandoned after 30 minutes by the worker reconciler or lazily on a balance read, POS reserve or another voucher claim. Both paths cancel reserved coupons and return their stock in the same transaction as releasing the point hold. Continuing the same unsigned claim refreshes its abandonment clock. The expiration path locks and rechecks the operation before releasing anything, so it cannot release a claim concurrently submitted by finalize. Submitted digests remain reserved until their outcome is known, including after Redis cache expiry. A different digest cannot replace an already-submitted digest. Sponsorship errors leave the durable reservation retryable with the same key; otherwise the unsigned-claim timeout releases it.

A changed voucher/member payload under the same organization-scoped key returns 409. Concurrent claims cannot oversell stock or spend points held by another voucher/POS request. How many non-cancelled vouchers of one kind a member may hold is the voucher's `perMemberLimit` (null: no limit; OCT-291). Used and expired ones count, including after a refund: refunding a used or expired voucher keeps it REDEEMED or EXPIRED, since the member did get it. Cancelled ones (failed, abandoned, or refunded while unused) don't count, and remain auditable. The claim or grant counts them under the voucher's row lock, so two claims by one member can't both take the last slot; past the limit it is a 409. A retry under the same key returns the same ownership before the count, so it never consumes the limit. The limit is a commercial setting, so it stays editable after publishing, like supply. Migration `0025_voucher_per_member_limit` replaced the old one-per-member unique index and set `perMemberLimit = 1` on existing vouchers, so they behave as before. Historical pre-migration Postgres-only claims remain historical records; this change does not fabricate chain receipts or debit them again.

### Reissuing a used voucher

`POST /v1/rewards/claims/:id/reissue` (`write`, OCT-263) gives a customer a used voucher's benefit back as a new voucher of the same kind, for example when the booking it paid for was cancelled in time. `:id` is the used voucher; the body is `{ idempotencyKey, reason }`, the reason 1–500 characters, such as the booking reference. The answer is the new voucher, as a grant answers, with `reissuedFromOwnershipId`.

- The used voucher stays REDEEMED, in Postgres and on-chain. The new one is a grant (`VOUCHER_GRANT`, `grant_voucher`), so the chain shows what happened: the customer used one voucher, and the business later gave one back. Reopening the used voucher was rejected: it needs a Move change and makes a used record changeable. If a Move change is ever needed, for instance to keep the original deadline, it is a new `reissue_voucher` behind the same route.
- Only a REDEEMED voucher, once: a second reissue is a 409 naming the first one's serial, and the partial unique index `voucher_ownership_reissued_from_idx` backs it. A reissued voucher is never reissued in turn.
- One compensation: a voucher whose points were refunded can't be reissued, and a reissued one can't be refunded (`it was reissued as <serial>`). Both take the catalog row, then the voucher row, so a concurrent refund and reissue have one winner.
- Whether the cancellation came in time is the business's call: OctaP holds no bookings.
- No points, no unit of stock (`claimedCount` doesn't move, and a DEPLETED, PAUSED or ARCHIVED catalog doesn't block it), and no slot of `perMemberLimit`: the used voucher holds that unit and that slot. Analytics count the new voucher as one more issued, and its use as one more use.
- The new voucher's deadline counts from the reissue, like any grant: `min(issued + validForDays, expiresAt)`. When `expiresAt` is past or under 24 hours away it is a 400, since the chain would refuse to issue it.
- `voucher.granted` carries `reissuedFromOwnershipId` when the chain records it. If the chain refuses, the new voucher is CANCELLED, returns no unit, and the used voucher can be reissued again with a new key.
- The audit log records `voucher.reissued` with the API key, targeting the new voucher.

## Lifecycle

`POST /v1/rewards/vouchers` asks for ACTIVE by default and also accepts DRAFT or PAUSED. `PATCH /v1/rewards/vouchers/:id` edits permitted fields or sets DRAFT/ACTIVE/PAUSED. Both require a merchant `write` scope; reads require `read`. See Publishing for what becomes immutable.

Supply cannot fall below claimed count; an exhausted voucher, or one with less than 24 hours left before it expires, cannot be activated. Claims and grants need the same 24 hours of use left, which the contract enforces too (`voucher_terms::is_issuable`). Increasing exhausted supply requires explicit activation. Pausing prevents new claims but does not revoke already-issued vouchers or alter their benefit/expiry.

Dates must be real calendar dates in ISO date-time format with seconds and a timezone (for example `2030-01-01T00:00:00Z`). Impossible dates and out-of-range times are rejected. Numerically equivalent discount strings such as `10` and `10.00` represent the same benefit.

Claims and voucher use reject inactive organizations, blocked global identities or inactive organization members. An expired voucher cannot be used.

### Expiry

`expires_at` is the truth, and the status follows it. Once a deadline passes, `expireDueVouchers` writes `EXPIRED`, and records one event per row in the same transaction:
- A customer's voucher (`voucher_ownerships`) goes `AVAILABLE → EXPIRED` at its own `expires_at`, and sends `voucher.member_expired`. One that is `RESERVED` is in a use or a claim the chain decides; if it comes back `AVAILABLE`, the next run expires it.
- A voucher (`vouchers`) goes `ACTIVE`, `PAUSED` or `DEPLETED` → `EXPIRED` when its claim window (`expires_at`) closes, and sends `voucher.expired`. A `DRAFT` or `PENDING_APPROVAL` one keeps its status: it can't go live past its expiry anyway. An `EXPIRED` voucher refuses a status change (409), since it would only be expired again; its supply and metadata stay editable, and it stays `EXPIRED`. Customers who already hold it keep their own deadline.

### Ending a voucher now

The Owner can end a published voucher before its claim window closes, from the console: `POST /v1/console/organizations/:id/vouchers/:voucherId/end`. Only the Owner, never an API key or MCP: it can't be undone.
- Only a voucher that is `ACTIVE`, `PAUSED` or `DEPLETED`, with its terms on-chain (`PUBLISHED`) and its window still open (409 otherwise). It becomes `EXPIRED`, as if its window had closed, with `ended_early_at` and `ended_early_by_user_id`, and sends `voucher.expired` with `endedEarly`. A check constraint keeps `ended_early_at` only on an `EXPIRED` voucher. Claims and grants stop at once: they check the status under the same voucher lock.
- Nothing on-chain changes: `expires_at` is a published term, so the chain still holds the original window. A new claim, grant or reissue is refused from then on. One accepted before (`pending`, still waiting for the member's signature or the chain) can still settle into a held copy; End now again refunds it once it has, if it was bought with points.
- Copies members hold keep their own deadline. With `refundUnused: true`, every unused copy bought with points (`AVAILABLE`, nothing in flight, before its deadline, with a claim transaction) is refunded after the voucher has ended, one at a time through `ReversalService`, the same path as "Reversing a claim": its refund-policy snapshot decides, and the chain cancels it (`cancel_voucher`). Only a copy still unused when its turn comes is refunded: one used or past its deadline meanwhile is left alone, whatever the policy says about used or expired copies. A copy that can't be refunded is listed in `notRefunded` with the reason; the rest go on. When the policy restocks unused copies (`restockUnused`), the unit returns to the count, but the voucher stays `EXPIRED`.
- Given, free and reissued copies have nothing to refund and stay usable until their deadline; used copies don't change. Nothing in the contract cancels a granted copy.
- Ending one already ended changes nothing and sends nothing, so calling it again retries the refunds left (each refund's idempotency key is `voucher-end:<copy id>`). `dryRun: true` changes nothing and answers the copies by kind (`paidUnused`, `freeUnused`, `used`, `pending`), for the confirm dialog.
- To offer it again, create a new voucher under a new code; the console's Duplicate does that.

Two paths call it. `VoucherExpiryWorker` sweeps every organization at start and every `VOUCHER_EXPIRY_SWEEP_INTERVAL_MS` (60 s by default), batch after batch. Before a read returns vouchers, `RewardsRepository.expireDueFor` expires what that read returns, so no read shows something expired as usable: the voucher list and voucher batches expire the catalog's vouchers, a voucher's detail that voucher, a member's list that member's vouchers, a claim that one voucher. A read never pays for the organization's whole backlog, such as thousands of customers' vouchers due at the same midnight: the sweep keeps that. Both skip rows another transaction holds (`SKIP LOCKED`) and repeat the status condition in the update, so they never block a use or a claim and never write a row or its event twice. The expiry runs outside the request context: it is the system's change, not the reader's, and is not audited. The chain needs nothing: it checks deadlines when a voucher is claimed or used, and so do the use and claim checks here. The successful transition queues exactly one `voucher.redeemed` webhook in the same database transaction, retaining OCT-244's outbox guarantee.

## Configurable organization refund policies

This is separate from the Sui points policy. Settings are data in the append-only `voucher_refund_policies` table; `domain/rewards/refund-policy.ts` evaluates them. The reversal repository invokes that evaluator on the current coupon after locking its catalog and ownership rows. Eligibility, coupon state, catalog stock, points reversal and audit metadata commit or roll back together. The existing worker dispatch/reconciliation of the on-chain reversal is unchanged; its documented asynchronous reversal limitations still apply.

- `GET /v1/rewards/refund-policy` (`read`): latest settings for vouchers published from now on, or default version 0.
- `GET /v1/rewards/refund-policy/history` (`read`): history newest first; `limit` defaults to 50 (maximum 100), with an exclusive `beforeVersion` cursor.
- `PUT /v1/console/organizations/:organizationId/refund-policy` (console session, active Owner only): full replacement, appending a new version. The same console path also serves `GET` and `GET /history`, Owner only. A Business Developer is a 403 on all three. No API key publishes a policy (OCT-301): the policy alone decides which coupons a `write` key may refund, so only the Owner sets it.

Example replacement body:

```json
{
  "allowUnused": true,
  "allowExpired": true,
  "allowRedeemed": false,
  "restockUnused": true,
  "refundWindowDays": 30,
  "reason": "Allow unused and expired coupon refunds within thirty days"
}
```

All settings are required. `refundWindowDays` is null (no limit) or an integer from 1 to 3650, measured as elapsed days since claim; the boundary is exclusive. The default permits only unused/unexpired refunds, returns their stock, and has no time limit. A voucher takes the latest policy when it starts publishing and publishes it with its terms, so the chain holds the refund promise too. Every coupon of that voucher keeps it, returned as `refundPolicy` in claim and member-voucher responses. A policy update affects only vouchers published afterwards.

Publishing records the actor, timestamp and required reason. The actor is `createdByUserId`, the Owner who published from the console; versions an `admin` API key published before OCT-301 keep `createdByCredentialId` instead. A check constraint requires exactly one of the two. Neither has a foreign key, so the actor ID remains in history after that user or credential is removed. The Owner check runs inside the publishing transaction, after the organization row lock that also serializes versions, so concurrent publishers allocate distinct sequential versions. The policy table permits tenant-scoped SELECT and INSERT, not UPDATE or DELETE, for the application role. A refund records the applied policy, prior coupon state, decision, stock effect and refunding credential on the REVERSAL transaction, alongside the existing refund reason. The existing reversal unique index prevents a second refund of the same claim.

An allowed unused refund cancels the coupon; stock returns only when `restockUnused` is true. Setting it to false means each claim permanently consumes a limited campaign allocation, including cancellations; `claimedCount` therefore remains allocated. Use true when canceled inventory should become claimable again.

An allowed redeemed/expired refund preserves usage/expiry history and never returns stock, even if `restockUnused` is true. Refunding never reactivates a coupon or extends its expiry.

For example, `refundWindowDays: 1` permits a points refund strictly before 24 elapsed hours after claiming. This is not an appointment-relative deadline: to give back a voucher used for a booking cancelled in time, reissue it (see [Reissuing a used voucher](#reissuing-a-used-voucher)). An explicit used-coupon refund is an exceptional service recovery action, such as a benefit delivered incorrectly; it retains the delivered-benefit history, and the Owner opts into it with `allowRedeemed`.

RESERVED and CANCELLED coupons remain ineligible under every policy. Approval queues, staff-role rules and expiry extensions are not provided by these endpoints; reissuing a used voucher is its own route, below. A `write` credential refunds whatever the coupon's snapshot allows, redeemed and expired coupons included, judged on the locked coupon state; an AVAILABLE coupon past its deadline that the sweep has not reached yet still counts as expired. There is no separate scope for these refunds: the `admin` scope was retired in OCT-301, and a legacy key that still lists it gains nothing from it.

Node SDK: `getVoucherRefundPolicy`, `listVoucherRefundPolicyHistory(query?, options?)`; both accept `RequestOptions`. `setVoucherRefundPolicy` was removed in 0.2.0. Never put an API key in a browser.

Apply migration `0013_voucher_refund_policies` after `0012_voucher_claim_reserve_command_type` and deploy the corresponding API/worker code together. Existing coupon data does not need to be reset for the migration.