---
title: Earn and reverse points
description: Issue points for a purchase, and take them back after a refund or chargeback.
---

## Earn points

Call this from your server after a customer pays. Send money, not points: OctaP applies your program's earn rate.

```ts
const earn = await client.earnPoints({
  organizationEndUserId: memberId,
  purchaseAmount: order.totalMinorUnits,
  idempotencyKey: `earn-${order.id}`,
  receiptReference: order.id,
  metadata: { store: 'district-1' },
});
```

`receiptReference` and `metadata` are optional, and they count as part of the request when a key is reused.

### Boost an earn with a campaign

An Owner can run a time-boxed campaign in the console, such as "weekend 2x points". List the live ones with [`listCampaigns({ live: true })`](/reference/node/credits/#listcampaigns), let the cashier pick, and send its id:

```ts
await client.earnPoints({
  organizationEndUserId: memberId,
  purchaseAmount: order.totalMinorUnits,
  idempotencyKey: `earn-${order.id}`,
  campaignId: weekendCampaignId,
});
```

Points become `floor(floor(purchaseAmount ÷ pointValueVnd) × earnBps × multiplierBps ÷ 10⁸)`: 100,000 at 100 basis points, 1 point = 1 ₫ and 2x (`multiplierBps` 20000) earns 2,000. The multiplier is at most 10x, enforced on-chain, the campaign's id is recorded on-chain with the earn, and boosted points still come out of your [issuance budget](/concepts/issuance-budget/).

OctaP never picks a campaign for you, and one earn takes at most one. If the campaign isn't `ACTIVE`, is outside its dates, or has no multiplier, the earn is refused with a 422 instead of earning at the base rate, so a misconfigured till shows up at once. `campaignId` is part of the request when a key is reused: retrying with another campaign is a 409.

A campaign's dates only decide which earns it boosts. Vouchers in the campaign keep their own claim deadline (`expiresAt`) and use period (`validForDays`): to end them with the campaign, give them the same `expiresAt`.

### Know when points are spendable

The response is `PENDING`, or `AWAITING_BUDGET` when the [issuance budget](/concepts/issuance-budget/#when-the-budget-runs-out) can't cover it yet: the earn waits up to 72 hours for a top-up, then is sent or fails. Act on the [`credits.earn.confirmed`](/reference/webhook-events/#creditsearnconfirmed) webhook, or read history:

```ts
const {
  items: [latest],
} = await client.listTransactions(memberId, { limit: 1 });
if (latest.status === 'CONFIRMED') {
  showPoints(latest.pointsAmount);
}
```

A member's first earn also opens their on-chain account, so it can take longer than later ones.

### Refusals

| Status | Meaning |
| --- | --- |
| 400 | Invalid amount. A purchase too small to earn one point is not an error: it returns `CONFIRMED` with `pointsEarned: 0` |
| 403 | The organization or member isn't active, or the key lacks `write` |
| 404 | The member isn't in your organization |
| 409 | The key was already used for a different request |
| 422 | Your organization's program isn't provisioned |

### When an earn fails

An accepted earn can still fail on the chain. The hold is released, nothing is credited, and you get the [`credits.earn.failed`](/reference/webhook-events/#creditsearnfailed) webhook.

The key stays used, so repeating the request returns the same `FAILED` result. A `FAILED` earn definitely credited nothing, so it is safe to try again with a **new** key. Do this only for `FAILED`: after a timeout or a `PENDING` or `AWAITING_BUDGET` status, keep the same key.

## Reverse a transaction

Reverse a confirmed earn after a refund or chargeback. `reason` is required.

```ts
const reversal = await client.reverseTransaction({
  transactionId: earn.transactionId,
  idempotencyKey: `refund-${order.id}`,
  reason: 'Customer returned the order',
});
```

You can reverse confirmed `EARN` and `REDEEM` transactions. An `EARN` can be reversed only while all of its points are still unspent, not held by a redemption in progress, and more than 10 minutes from expiry, the same rule the chain applies. Otherwise the call fails with `409`, and you compensate the customer outside the ledger. A `PENDING` transaction can't be reversed: it either settles or gets released. Reversing an `AWAITING_BUDGET` earn cancels it: nothing is taken back, the response has `pointsAmount: 0`, and the earn fails with `CANCELLED`.

To reverse a paid voucher claim, reverse its `REDEEM` transaction. See [Refunds](/guides/manage-vouchers/#refunds).
