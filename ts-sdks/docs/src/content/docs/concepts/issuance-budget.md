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

The Owner sets a new cap:

```http
POST /v1/console/organizations/:id/change-requests
Authorization: Bearer <Google ID token>

{ "requestType": "PROGRAM_CAP_CHANGE", "payload": { "budgetCap": 2000000 }, "reason": "Season plan" }
```

The cap is the Owner's decision alone. Every change, up or down, applies at once, with no System Admin review.

Every change needs a code from the Owner's sign-in email first. Without one, the request is a 403 `EMAIL_CODE_REQUIRED` and nothing is recorded. The console asks for the code, then sends the change again. One code covers the Owner's changes in that organization for 10 minutes.

The new cap must differ from the current one and can't go below what the program is already funded with, or the request is a 400: points already on the chain are never taken back. The cap is OctaP's own limit, so changing it involves no chain transaction.

This API isn't part of the SDK, because cap changes use a console session, not an API key.

## Get a warning before it runs out

OctaP checks every 5 minutes and sends the [`budget.low`](/reference/webhook-events/#budgetlow) webhook when your budget crosses one of the Owner's percentages used (80% and 95% by default), or will last the Owner's number of days or fewer at the last 30 days' pace (14 by default). Each crossing sends one event, and days left at most one a day. A top-up that brings usage back below a percentage lets it fire again. Nothing is sent before the program's first earn.

The Owner can also ask for [`budget.issuance_unusual`](/reference/webhook-events/#budgetissuance_unusual): more points in one day than a limit, or no earns for some hours. Every alert also shows in the console's notifications and, unless the Owner turns it off, is emailed to every Owner with a link to top up. Owners change these in the console (Settings, Program, Budget alerts); Business Developers can read them. Every change goes to the audit log.

Usage is measured against `capacity`, which is your initial budget plus every applied top-up. With several shards, it follows the fullest one, because a dry shard refuses earns even while others have budget left. `warningThreshold` in `getIssuanceBudget` shows the highest of the Owner's percentages reached, and `usedPercent` the share used.

## When the budget runs out

The budget never goes below zero, and an earn is never refused for it. An earn the budget can't cover is accepted as `AWAITING_BUDGET` instead, and you get [`credits.earn.awaiting_budget`](/reference/webhook-events/#creditsearnawaiting_budget). That happens when it is accepted, or later, if the chain finds the earn's shard dry. A waiting earn uses no budget and credits nothing yet; the customer sees its points as pending.

- **After a top-up:** waiting earns are sent oldest first, as far as the top-up goes, each with the points computed when it was accepted. `awaiting` in `getIssuanceBudget` shows how many wait, their points, the smallest top-up that sends them all (`topUpNeeded`) and how far the cap must rise first for it (`capRaiseNeeded`).
- **After 72 hours without one:** it fails with [`credits.earn.failed`](/reference/webhook-events/#creditsearnfailed) and `failureCode: 'BUDGET_EXHAUSTED'`. Its pending points and license transaction are given back. To try again after a top-up, use a [new idempotency key](/guides/earn-and-reverse-points/#when-an-earn-fails).
- **Cancelled order:** reverse the waiting earn. Nothing is taken back, and it fails with `CANCELLED`.
- **Program, organization or license stops accepting earns:** waiting earns fail with `REJECTED`, and no budget alert is sent.

An earn draws only on its own shard, chosen by its idempotency key. With several shards, an earn waits while its shard is dry even if another shard has budget.

A program with several budget shards splits its budget evenly, and a shard never borrows from another. So an earn can be refused while `remaining` is above zero. `shards` shows each amount.
