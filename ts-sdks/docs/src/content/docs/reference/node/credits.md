---
title: Identity and credits
description: Node SDK methods for verifying customers, earning, balances and spending points.
---

## verifyCustomer

Checks the customer token from the Browser SDK's `getIdToken()`. Writes nothing.

`POST /v1/identity/verify` · Scope: `read`

```ts
verifyCustomer(token: string, options?): Promise<VerifyCustomerResponse>
```

| Returned field | Type | Description |
| --- | --- | --- |
| `endUserId` | `string \| null` | `null` only if the customer's account was removed after they signed in |
| `suiAddress` | `string` | The customer's address |
| `memberId` | `string \| null` | Their ID in your organization. Signing in enrolls them, so `null` only if the membership was removed. |
| `active` | `boolean` | True only when reward operations will accept this member |

Throws `OctaApiError` with status 401 for an invalid or expired token, or one issued for another organization.

## earnPoints

Accepts an earn for a purchase. [Guide](/guides/earn-and-reverse-points/)

`POST /v1/credits/earn` · Scope: `write`

```ts
earnPoints(request: EarnPointsRequest, options?): Promise<EarnPointsResponse>
```

| Parameter | Type | Description |
| --- | --- | --- |
| `organizationEndUserId` | `string` | **Required.** The member. |
| `purchaseAmount` | `number` | **Required.** Positive safe integer, in the currency's smallest unit. |
| `idempotencyKey` | `string` | **Required.** Stable across retries. |
| `receiptReference` | `string` | Your reference. |
| `metadata` | `object` | Your data, stored with the transaction. |
| `campaignId` | `string` | A campaign whose multiplier applies. It must be yours, `ACTIVE`, within its dates and have a multiplier, or the earn is a 422. Omit it for an ordinary earn. |

If the member has a membership level with extra points, OctaP adds them on its own. You send nothing for it. A campaign and a level add together: 2x and 1.5x give 2.5x, and the total never goes above 10x.

| Returned field | Type | Description |
| --- | --- | --- |
| `transactionId` | `string` | |
| `organizationEndUserId` | `string` | |
| `purchaseAmount` | `number \| null` | `null` only for older transactions |
| `estimatedPoints` | `number \| null` | Set while `PENDING` |
| `pointsEarned` | `number \| null` | Actual points, once confirmed |
| `newBalance` | `number` | Confirmed balance, which excludes this earn while it is pending |
| `status` | [`LoyaltyTxStatus`](/reference/status-values/) | |
| `idempotencyKey` | `string` | |
| `multiplierBps` | `number` | The whole boost: 10000 is 1x (none), 25000 is 2.5x |
| `level` | `{ id, name, multiplierBps } \| null` | The member's level that gave extra points, or `null` |

## listCampaigns

Lists your campaigns, newest first, without archived ones. Owners create and approve campaigns in the console; a till reads them here to offer the cashier a choice.

`GET /v1/campaigns` · Scope: `read`

```ts
listCampaigns(query?: { live?: boolean }, options?): Promise<CampaignDto[]>
```

With `live: true`, only campaigns whose `earnBoostLive` is `true` are returned: `ACTIVE`, within `startsAt`–`endsAt`, with a `multiplierBps`. Send the chosen `id` as `campaignId` on [`earnPoints`](#earnpoints).

| Returned field | Type | Description |
| --- | --- | --- |
| `id` | `string` | Send it as `campaignId` |
| `name`, `description` | `string`, `string \| null` | |
| `status` | `'DRAFT' \| 'ACTIVE' \| 'PAUSED' \| 'ENDED' \| 'ARCHIVED'` | An `ACTIVE` or `PAUSED` campaign becomes `ENDED` once `endsAt` has passed |
| `startsAt`, `endsAt` | `string` | ISO 8601 |
| `multiplierBps` | `number \| null` | 20000 is 2x. `null` for a campaign that only groups vouchers |
| `earnBoostLive` | `boolean` | Whether an earn naming it is boosted right now |

A campaign can stop being live between the list and the earn, which is then a 422: earn again without `campaignId`, or list again.

## getCampaign

`GET /v1/campaigns/:campaignId` · Scope: `read`

```ts
getCampaign(campaignId: string, options?): Promise<CampaignDto>
```

Another organization's campaign is a 404.

## getMembership

Reads your membership levels, lowest first. While levels are off, `levels` is empty.

`GET /v1/membership` · Scope: `read`

```ts
getMembership(options?): Promise<MembershipSettingsDto>
```

| Returned field | Type | Description |
| --- | --- | --- |
| `mode` | `'OFF' \| 'OCTAP' \| 'OWN_CODE'` | `OCTAP`: OctaP moves members by a rule. `OWN_CODE`: your server sets levels with `setMemberLevel` |
| `rule` | `'POINTS_EARNED' \| 'MONEY_SPENT' \| 'PURCHASE_COUNT' \| 'MANUAL' \| null` | What moves a member up |
| `downgrade` | `'NEVER' \| 'YEARLY'` | |
| `levels` | `MembershipLevelDto[]` | Each with `id`, `name`, `target` and `multiplierBps` |

## getMemberProfile

Reads one member's name, email, status and level. The phone number is included only when the customer shares it with your business. Use it on your server, for example to email a customer after `membership.level.changed`.

`GET /v1/members/:memberId` · Scope: `read`

```ts
getMemberProfile(memberId: string, options?): Promise<MemberProfile>
```

## getMemberLevel

Reads a member's level and how far the next one is.

`GET /v1/membership/members/:memberId` · Scope: `read`

```ts
getMemberLevel(memberId: string, options?): Promise<MembershipProgressDto>
```

`level` is `null` when the member has none or levels are off. `progress` is set only while OctaP moves members by a rule that counts something: `total` so far, and `next` with the `remaining` amount.

## setMemberLevel

Sets a member's level, or clears it with `levelId: null`. In `OWN_CODE` mode this is how your levels reach OctaP. While OctaP runs the levels, a level set here counts as set by hand, and the rule leaves it alone.

`PUT /v1/membership/members/:memberId/level` · Scope: `write`

```ts
setMemberLevel(memberId: string, input: { levelId: string | null; reason?: string }, options?): Promise<MembershipProgressDto>
```

Your license must include membership levels. While levels are off it is a 409, and a level of another organization is a 404. `reason` is kept in the member's level history; leave personal data out of it.

## getBalance

Reads a member's balance.

`GET /v1/credits/members/:memberId/balance` · Scope: `read`

```ts
getBalance(memberId: string, options?): Promise<CreditBalanceSnapshot>
getBalance(programId: string, memberId: string, options?): Promise<BalanceSnapshot>
```

| Returned field | Type | Description |
| --- | --- | --- |
| `organizationEndUserId` | `string` | |
| `confirmedBalance` | `number` | Spendable points |
| `pendingEarn` | `number` | Estimated points on the way |
| `pendingRedemption` | `number` | Points held for a spend |
| `lifetimeEarned` | `number` | |
| `lifetimeRedeemed` | `number` | |
| `asOfCheckpoint` | `string \| null` | Last Sui checkpoint indexed |
| `observedAt` | `string` | When this was read, in ISO 8601 |
| `stale` | `boolean` | True while something is pending |
| `creditAccountId` | `string \| null` | The member's `CreditAccount` on Sui; `null` until their first earn opens it |

With a sandbox key (`octap_test_`), this is the member's sandbox balance, with `isSandbox: true`. Its `creditAccountId` is `null` until their first sandbox earn, then `sandbox_…`: nothing on Sui, so don't link it to an explorer, but a check for an open account passes as it would live.

With a `programId`, the program can be your program's row ID or on-chain ID, and any other value gets a 404. This form returns `BalanceSnapshot`: `confirmed_balance`, `pending_earn` and `pending_redemption` as strings, plus `as_of_checkpoint`, `observed_at` and `stale`.

## getIssuanceBudget

Reads how many more points your program may issue, live from the chain. [Concept](/concepts/issuance-budget/)

`GET /v1/credits/budget` · Scope: `read`

```ts
getIssuanceBudget(options?): Promise<IssuanceBudgetDto>
```

| Returned field | Type | Description |
| --- | --- | --- |
| `organizationId` | `string` | |
| `remaining` | `number` | Points left across all shards. Earns in flight aren't subtracted yet. |
| `initialBudget` | `number` | The figure set at provisioning, before any top-up |
| `capacity` | `number` | `initialBudget` plus every applied top-up |
| `warningThreshold` | `80 \| 95 \| null` | The percentage used that the fullest shard has crossed |
| `shards` | `{ shardId, remaining }[]` | A shard never borrows from another |
| `recentTopUps` | `{ operationId, amount, status, createdAt }[]` | Latest first, at most 20 |
| `observedAt` | `string` | When this was read, in ISO 8601 |

Throws `OctaApiError` with status 404 if you have no active program, and 503 if the chain can't be read.

## getLicense

Reads your organization's license: its plan, until when, what it includes, and how much of each limit is in use.

`GET /v1/license` · Scope: `read`

```ts
getLicense(options?): Promise<OrganizationLicenseDto>
```

| Returned field | Type | Description |
| --- | --- | --- |
| `organizationId` | `string` | |
| `license` | `LicenseDto \| null` | `null` if the organization has no license |
| `license.tier` | `'TRIAL' \| 'STARTER' \| 'GROWTH' \| 'ENTERPRISE'` | |
| `license.startsAt`, `license.endsAt` | `string` | ISO 8601 |
| `license.state` | `'ACTIVE' \| 'GRACE' \| 'EXPIRED'` | `GRACE` for 7 days after `endsAt` (`graceEndsAt`), then `EXPIRED` |
| `license.daysLeft` | `number` | Whole days until `endsAt`, 0 once it has passed |
| `license.entitlements` | `{ features, limits }` | What the license includes, as it was when granted. A `null` limit is no limit |
| `usage` | `LicenseUsage \| null` | `transactionsMonthly` (confirmed earns and redeems this license month, from `periodStart` to `periodEnd`; the last month ends at `endsAt`), `members` (active, not blocked or unverified), `apiKeys` (active), `teamMembers` (active Owners and Business Developers) |

## listTransactions

Lists a member's transactions, newest first, one page at a time.

`GET /v1/credits/members/:memberId/transactions` · Scope: `read`

```ts
listTransactions(memberId: string, options?: RequestOptions & { limit?: number; cursor?: string; from?: string; to?: string }): Promise<LoyaltyTransactionPage>
```

Returns `{ items, nextCursor }`. `limit` is 1–100 and defaults to 25. To read the next page, pass `nextCursor` back as `cursor`; it is `null` on the last page. A `cursor` that is not one of this member's transactions is a 400.

To read a time window, pass `from` (included) and `to` (excluded), each an ISO 8601 date-time with an offset or `Z`, such as `2026-11-01T00:00:00+07:00`. Either one may be left out. A malformed date, or a `from` that isn't before `to`, is a 400.

```ts
// Everything this member did in November 2026, Vietnam time.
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

For an unconfirmed earn, `pointsAmount` is `null` and `estimatedPoints` holds the estimate. A failed earn has `null` for both.

## listOrganizationTransactions

Lists your whole organization's transactions, newest first, with each confirmed one's proof on Sui. Link `blockchainDigest` to a Sui explorer to show a customer the public record.

`GET /v1/credits/transactions` · Scope: `read`

```ts
listOrganizationTransactions(query?: OrganizationTransactionQuery, options?): Promise<LoyaltyTransactionPage>
```

| Parameter | Type | Description |
| --- | --- | --- |
| `type` | `LoyaltyTxType` | Only this type, such as `EARN` |
| `status` | `LoyaltyTxStatus` | Only this status, such as `CONFIRMED` |
| `memberId` | `string` | Only this member |
| `campaignId` | `string` | Only the earns this campaign boosted |
| `credentialId` | `string` | Only what this API key wrote, revoked keys included |
| `from` | `string` | Only transactions created at or after this ISO 8601 date-time (with an offset or `Z`) |
| `to` | `string` | Only transactions created before this ISO 8601 date-time; after `from` |
| `limit` | `number` | 1–100 |
| `cursor` | `string` | `nextCursor` from the previous page |

Returns `{ items, nextCursor }`, like `listTransactions`. A confirmed row carries `blockchainDigest` and `confirmedAt`. A cursor stays valid when its row's status changes later.

With a sandbox key (`octap_test_`), this is your sandbox history: every row has `isSandbox: true`, and its `sandbox_…` digest is nothing on Sui, so don't link it to an explorer. `credentialId` is then a sandbox key, and `campaignId` is a 400: a sandbox row keeps no campaign.

## getProgram

Reads your program and the earn policy published for it on Sui, beside the rules OctaP applies.

`GET /v1/credits/program` · Scope: `read`

```ts
getProgram(options?): Promise<ProgramEvidence>
```

| Returned field | Type | Description |
| --- | --- | --- |
| `programId` | `string` | |
| `status` | `string` | |
| `earnBps` | `number` | The % back OctaP applies, in basis points of the purchase value |
| `expiryMs` | `number` | How long earned points last |
| `pointValueVnd` | `number` | Whole ₫ off one point is worth now: a discount is points × `pointValueVnd` |
| `pendingPointValue` | `{ vnd, effectiveAt } \| null` | A scheduled point-value decrease, or `null` |
| `policyStatus` | `'MATCH' \| 'MISMATCH' \| 'UNAVAILABLE'` | `MATCH` when the chain's rules are the ones OctaP applies. `UNAVAILABLE` when the chain could not be read. |
| `policy` | `ProgramPolicyEvidence \| null` | The on-chain policy: `version`, `earnBps`, `expiryMs`, `publishedDigest`, `publishedAt`. `null` when `UNAVAILABLE`. |

## getProgramRules

Reads your program's rules over time.

`GET /v1/credits/program/rules` · Scope: `read`

```ts
getProgramRules(options?): Promise<ProgramRules>
```

| Returned field | Type | Description |
| --- | --- | --- |
| `current` | `ProgramRulesVersion` | The rules in force now |
| `upcoming` | `ProgramRulesVersion[]` | Changes announced for a later date, soonest first. A change that gives members less waits the program's notice period |
| `history` | `ProgramRulesVersion[]` | Every version in force so far, newest first, `current` included |

Show `upcoming` to customers, for example "From 9 Jan 2027, 1 point = 5 ₫". The [`program.rules.scheduled`](/reference/webhook-events/#program-and-budget-changes) webhook tells you when a change is announced.

## getBalanceReconciliation

Compares a member's balance as OctaP records it with what their `CreditAccount` on Sui can spend.

`GET /v1/credits/members/:memberId/reconciliation` · Scope: `read`

```ts
getBalanceReconciliation(memberId: string, options?): Promise<BalanceReconciliation>
```

| Returned field | Type | Description |
| --- | --- | --- |
| `status` | `'MATCH' \| 'PENDING' \| 'MISMATCH' \| 'UNAVAILABLE'` | `PENDING`: something for this member is still on its way to the chain, so ask again shortly. `MISMATCH`: nothing is in flight and the two differ. |
| `creditAccountId` | `string \| null` | `null` before the member's first earn |
| `recordedBalance` | `number` | OctaP's `confirmedBalance` |
| `ledgerBalance` | `number \| null` | What the chain says is spendable; `null` when `UNAVAILABLE` |
| `difference` | `number \| null` | `ledgerBalance - recordedBalance` |
| `checkedAt` | `string` | ISO 8601. The result is cached for up to 30 seconds. |

## reservePosRedemption

Holds a member's points and returns bytes for them to sign. [Guide](/guides/redeem-points-at-checkout/)

`POST /v1/credits/redeem/reserve` · Scope: `write`

```ts
reservePosRedemption(request: ReservePosRedemptionRequest, options?): Promise<ReservePosRedemptionResponse>
```

| Parameter | Type | Description |
| --- | --- | --- |
| `organizationEndUserId` | `string` | **Required.** |
| `pointsAmount` | `number` | **Required.** Greater than zero. |
| `idempotencyKey` | `string` | **Required.** |
| `orderReference` | `string` | **Required.** Your order id, 1–100 characters, no personal data. |
| `discountAmount` | `number` | **Required.** The discount on that order, in `currency`'s major units. Greater than zero. |
| `currency` | `string` | **Required.** ISO 4217 code, such as `VND`. |

The last three are hashed into the on-chain redemption the customer signs.

| Returned field | Type | Description |
| --- | --- | --- |
| `transactionId` | `string` | |
| `digest` | `string \| null` | `null` only if this key already settled |
| `transactionBytes` | `string \| null` | Base64, for the customer to sign |
| `status` | [`LoyaltyTxStatus`](/reference/status-values/) | |
| `idempotencyKey` | `string` | |

## finalizePosRedemption

Submits the customer's signature. Cancelling doesn't undo a submitted transaction.

`POST /v1/credits/redeem/finalize` · Public: the signature authorizes it

```ts
finalizePosRedemption(request: { digest: string; signature: string }, options?): Promise<FinalizePosRedemptionResponse>
```

Returns `transactionId`, `organizationEndUserId`, `pointsRedeemed`, `newBalance`, `status` and `blockchainDigest`.

## reverseTransaction

Reverses a confirmed `EARN` or `REDEEM`. [Guide](/guides/earn-and-reverse-points/#reverse-a-transaction)

`POST /v1/credits/transactions/:transactionId/reverse` · Scope: `write`

```ts
reverseTransaction(request: ReverseTransactionRequest, options?): Promise<ReverseTransactionResponse>
```

| Parameter | Type | Description |
| --- | --- | --- |
| `transactionId` | `string` | **Required.** The transaction to reverse. |
| `idempotencyKey` | `string` | **Required.** |
| `reason` | `string` | **Required.** |

Returns `reversalTransactionId`, `reversedTransactionId`, `organizationEndUserId`, `pointsAmount`, `newBalance` and `idempotencyKey`. An earn whose points are spent, held by a pending redemption, or expire within 10 minutes can't be reversed: `409`.
