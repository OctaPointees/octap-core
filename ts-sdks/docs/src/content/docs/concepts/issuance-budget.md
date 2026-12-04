---
title: Issuance budget
description: The limit on how many points your program can issue, and how to raise it.
---

Your issuance budget is the total number of points your program may still issue. It lives on the chain, and every earn subtracts the points it credits. It stops a bug or a wrong amount from issuing points without limit.

A budget is a number of points, not money. A top-up raises that number, and no payment moves. The value of the points you issue remains your commitment to your customers.

## How it works

1. **You set it once.** Your Owner chooses the initial budget, with the earn rate and point expiry, in the `PROVISION_PROGRAM` change request that sets up your program. The same request can set a **budget cap** (`budgetCap`): the most the program may ever be funded with, top-ups included. It is at least the initial budget and defaults to it. An OctaP System Admin approves or rejects the request.
2. **Earns use it.** A confirmed earn subtracts its points. Reversing an earn whose points weren't spent returns them.
3. **It doesn't reset.** The budget covers the life of the program, not a month.

Points that are redeemed or expire don't return to the budget.

## Check what remains

```ts
const budget = await client.getIssuanceBudget();
// budget.remaining, budget.initialBudget, budget.budgetCap, budget.topUpHeadroom, budget.shards, budget.recentTopUps
```

This needs the `read` scope. It reads the chain, so earns still in flight aren't subtracted yet. A 503 means the chain couldn't be read, so try again.

Portal users read the same data from these routes:

| Who | Route |
| --- | --- |
| Members of the organization | `GET /v1/console/organizations/:id/budget` |
| System Admins | `GET /v1/platform/organizations/:id/budget` |

## Top up

An organization Owner asks for an amount, with a reason:

```http
POST /v1/console/organizations/:id/change-requests
Authorization: Bearer <Google ID token>

{ "requestType": "BUDGET_TOP_UP", "payload": { "amount": 50000 }, "reason": "Campaign in December" }
```

A top-up that fits within the budget cap needs no review: the request is created `APPROVED`, and a worker applies it on the chain at once. It appears in `recentTopUps`, and the [`budget.topped_up`](/reference/webhook-events/#program-and-budget-changes) or `budget.top_up.failed` event tells you how it ended. `topUpHeadroom` in the budget read is how much fits right now: the cap minus the initial budget and every top-up that hasn't failed, including ones still being applied.

A top-up that doesn't fit is refused with a 409, and nothing is recorded. Raise the cap first, then ask again. One top-up runs at a time: while the last one is still being applied, or ended `UNKNOWN` and waits for an operator, another is refused with a 409. A repeat sent after the first one has finished counts as a new top-up, still bounded by the cap. OctaP never proposes a top-up for you, and the budget only grows.

| `recentTopUps[].status` | Meaning |
| --- | --- |
| `PENDING`, `PROCESSING` | Waiting for the chain |
| `SUBMITTED` | Applied |
| `FAILED` | Not applied, because the program no longer exists |
| `UNKNOWN` | It may have been applied. An operator has to check, and it is never retried automatically. |

## Change the budget cap

The Owner proposes a new cap:

```http
POST /v1/console/organizations/:id/change-requests
Authorization: Bearer <Google ID token>

{ "requestType": "PROGRAM_CAP_CHANGE", "payload": { "budgetCap": 2000000 }, "reason": "Season plan" }
```

The cap can go up or down, but never below what the program is already funded with: points already on the chain are never taken back. The cap is OctaP's own limit, so changing it involves no chain transaction.

**Raising the cap** is the one budget change an OctaP System Admin always reviews, because the cap is what lets top-ups skip review. A System Admin approves or rejects it at `POST /v1/platform/change-requests/:id/approve` or `/reject`, with a required reason. Only one can wait for review at a time. Approval checks the funded amount again, so a top-up that landed while the request waited can make it fail with a 409.

**Lowering the cap** only makes the program safer, so it needs no review. The Owner confirms it by typing the organization's slug in `confirmation`, and it applies at once:

```json
{ "requestType": "PROGRAM_CAP_CHANGE", "payload": { "budgetCap": 1500000 }, "reason": "Smaller season", "confirmation": "your-org-slug" }
```

Without the slug, typed exactly, it is a 400. While an increase waits for review, a decrease is a 409: both start from the same cap, so wait for the decision first.

This API isn't part of the SDK, because proposing and approving use portal sessions rather than API keys.

## Get a warning before it runs out

OctaP checks every few minutes and sends the [`budget.low`](/reference/webhook-events/#budgetlow) webhook when your budget crosses 80% and 95% used. Each crossing sends one event. A top-up that brings usage back below a threshold lets it fire again.

Usage is measured against `capacity`, which is your initial budget plus every applied top-up. With several shards, it follows the fullest one, because a dry shard refuses earns even while others have budget left. `warningThreshold` in `getIssuanceBudget` shows the current level.

## When the budget runs out

- **Before accepting:** an earn that the budget can't cover gets a 422, and nothing is reserved.
- **After accepting:** earns in flight aren't counted in that check, so an accepted earn can still fail. You then get the [`credits.earn.failed`](/reference/webhook-events/#creditsearnfailed) webhook with `failureCode: 'BUDGET_EXHAUSTED'`.

To retry a failed earn after a top-up, use a [new idempotency key](/guides/earn-and-reverse-points/#when-an-earn-fails).

A program with several budget shards splits its budget evenly, and a shard never borrows from another. So an earn can be refused while `remaining` is above zero. `shards` shows each amount.
