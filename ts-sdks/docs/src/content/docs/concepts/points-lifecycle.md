---
title: Points lifecycle
description: How purchases become points, and what pending and confirmed mean.
---

Sui is the authority on confirmed points, and a chain transaction takes time. So OctaP accepts your command first, then reports the result when the chain answers.

## Earning

1. **You send a purchase amount.** OctaP counts it in whole point-values, then calculates `floor(floor(purchaseAmount ÷ pointValueVnd) × earnBps ÷ 10000)`, where `earnBps` is your program's % back in basis points (300 = 3%) and `pointValueVnd` what one point is worth in ₫. With 1 point = 1 ₫ that is simply `floor(purchaseAmount × earnBps ÷ 10000)`. The chain is sent `purchase_amount = floor(purchase ÷ point value)` and applies the rate itself. A purchase too small to earn a whole point is recorded as a `CONFIRMED` earn of 0 points and never sent to the chain. An earn that names a [campaign](/guides/earn-and-reverse-points/#boost-an-earn-with-a-campaign) is also multiplied by its `multiplierBps ÷ 10000`, with one rounding over the whole product.
2. **The estimate is held.** The transaction is `PENDING` and the estimate is in `pendingEarn`. The customer can't spend it.
3. **The chain answers.** On confirmation, the actual amount moves into `confirmedBalance`. On failure, the hold is released and nothing is credited.

For example, 100,000 at 100 basis points (1%) and 1 point = 1 ₫ reserves 1,000 estimated points and confirms 1,000 points. At 1 point = 1,000 ₫ and 0.1% back (10 basis points), 2,500,999 counts as 2,500 point-values and earns 2 points, worth 2,000 ₫. The estimate can differ from the result, so only trust confirmed amounts.

`earnBps` changes only through your Owner's `UPDATE_EARN_RATE` request, which the Owner confirms by typing the organization's slug. An earn still pending when the new rate reaches the chain confirms at the new rate, which is one way the estimate can differ.

A purchase that rounds down to zero points is refused with a 400, because the chain would abort it. Each earn also has to fit your [issuance budget](/concepts/issuance-budget/).

## What each field means

| Where | Field | While pending | After confirmation |
| --- | --- | --- | --- |
| Earn response | `estimatedPoints` | The estimate | `null` |
| Earn response | `pointsEarned` | `null` | Actual points |
| History | `pointsAmount` | `null` for an earn | Actual points |
| History | `estimatedPoints` | The estimate | `null` |
| Balance | `pendingEarn` | Includes the estimate | Released |
| Balance | `confirmedBalance` | Excludes it | Includes actual points |

A balance with `stale: true` has something pending, so part of it can still change.

## Spending

Spending works the other way around: a hold first, then the customer's signature.

1. **You reserve.** Your server reserves the points, which moves them into `pendingRedemption`, and gets transaction bytes.
2. **The customer signs.** Their device signs the bytes.
3. **It is finalized.** The signed transaction goes to the chain. Only the chain's verdict debits `confirmedBalance`.

A hold that is never signed is released after 30 minutes. The release runs on the next balance read or reservation for that member, and a worker also sweeps abandoned voucher claims. A hold with a submitted transaction is never released by age alone.

## Expiry

Points expire according to your program's policy. OctaP removes expired points from the balance when it next reads or spends them, even before the chain reports it.

## When the rules change

Your program's rules (% back, what a point is worth, how long points last) can change after launch. Each change is a numbered version with the date it was announced and the date it takes effect, readable with `GET /v1/credits/program/rules`.

- A change good for members (a higher % back or point value, a longer expiry, a longer notice period) applies at once.
- A change that gives members less waits your program's notice period, chosen at set-up (30–90 days, 30 by default), counted to the second from when your Owner made it. Until then the old rules apply. A date once announced never moves, even if the notice period changes later.
- A shorter expiry applies only to points earned from its date; points already earned keep the expiry they were earned with. A lower point value applies to every point once it takes effect.
- A new change of the same kind replaces the one still waiting and starts its notice again.

`program.rules.scheduled` tells you when a change is announced, so you can tell your customers; `program.rules.changed` when a version takes effect.

## Reversals

A reversal undoes a confirmed earn or redemption in the ledger straight away, and a chain-confirmed original is also mirrored on-chain afterwards. An earn can be reversed only while all of its points are unspent, not held by a pending redemption, and more than 10 minutes from expiry, so a reversal never leaves a negative balance.
