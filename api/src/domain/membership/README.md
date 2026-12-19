# Membership levels (OCT-408)

Each organization makes its own levels (Silver, Gold, …) in one of three modes: `OFF` (the default),
`OCTAP` (OctaP runs them) or `OWN_CODE` (the business's server sends each customer's level).

| Who | Routes |
| --- | --- |
| Owner | `PUT /v1/console/organizations/:organizationId/membership`, `POST …/preview`, `PUT …/members/:memberId/level`, `DELETE …/members/:memberId/level/manual` |
| Owner, Business Developer | `GET …/membership`, `GET …/membership/templates`, `GET …/members/:memberId/level`, `GET …/level/history` |
| API key | `GET /v1/membership`, `GET /v1/membership/members/:memberId` (`read`), `PUT …/level` (`write`) |
| Customer | `POST /v1/membership/me` with their customer token: their own level only |

Membership levels are the `membership.levels` license feature: Starter, Growth and Enterprise, not
the trial (since migration 0102). Without it, every change above is a 402 `LICENSE_FEATURE_NOT_INCLUDED`. Reads, the preview and
automatic moves go on, so a downgraded organization keeps its levels. Earns get no extra points from a
level, and are never refused for it: a merchant's app keeps working. The customer-facing reads
(`GET …/members/:memberId`, `/me`) then report each level's `multiplierBps` as 10000, what an earn gets;
the console shows what is configured. Before a renewal onto a plan without it, `license.expiry_notice`
names it in `featuresLost`.

## Rules

- A counting rule (`POINTS_EARNED`, `MONEY_SPENT`, `PURCHASE_COUNT`) totals the customer's CONFIRMED earns, so
  spending points lowers nothing and a reversed earn stops counting. Purchases from before the levels were
  turned on count. `MANUAL` moves no one.
- `downgrade: NEVER` counts every purchase, and no one moves down. `YEARLY` counts the last 12 months. 12
  months after reaching a level, the customer moves down at most one level if those months earned less, and
  another 12 months begin.
- A refund (a reversed earn) can lower the level at once, in either mode: it undoes a purchase, so it can't
  keep a level that purchase bought. The customer gets at most the level their remaining purchases reach.
  With `YEARLY`, those are the purchases from the 12 months before they reached their level, and since.
  The history says `MOVED_DOWN`, with the reversed earn in `rule.reversedTransactionId`.
- A level set by hand stays until the Owner removes the manual choice. The Owner must give a reason. The
  business's server can't overwrite it either, in own-code mode (409). Turning levels off hides them, changes
  no customer, and no 12-month check runs. Turning them on again gives anyone whose date passed a full year.
- Saving replaces the settings. Every current level must be kept or listed in `removed`, so a form that missed
  a level is a 409. Removing a level customers hold needs `moveToLevelId` (`null` for no level).

## How a customer moves

A confirmed earn, an enrollment, a refund or a settings change marks the customer's row
(`requestLevelCheck`), in the same transaction. A refund also names the reversed earn
(`reversed_transaction_id`), so the check may lower the level. `MembershipLevelWorker` takes marked customers, and those whose 12 months are over, and
recounts each under a lock. The total is never added to, so a repeated or concurrent check moves them once.

It polls every `MEMBERSHIP_LEVEL_POLL_INTERVAL_MS` (a minute by default), and also right after an earn is
confirmed: the chain submit processor, the indexer and the chain outcome reconciler ask through
`LevelCheckSignal` once the confirm has committed, and the worker polls `LEVEL_CHECK_SOON_MS` (250 ms) later,
once for a burst. So a customer who crosses a level sees it within seconds of the earn confirming, and the
store's `membership.level.changed` webhook follows. The signal is in-process: earns are confirmed in the worker
process, where the level worker runs. A refund (accepted by the API) or a settings change still waits for the
next poll.
Lock order: the settings row, then the customer's row.

Every change is a `membership_level_changes` row: who, when, why, and the rule with its numbers. The preview
puts every customer through the worker's own rule (`indexAfterCheck`), so it matches what saving does.

Settings changes and levels set by hand are also in the audit log. Automatic moves are only in the history.

## Extra points (OCT-411)

Each level has a `multiplierBps`: 10000 (1x) gives nothing extra, 15000 gives 1.5x, at most 100000 (10x).
Templates start every level at 1x, because extra points use up the issuance budget faster.

- **When it applies.** On every earn of a customer who holds the level, while the mode is `OCTAP` or `OWN_CODE`.
  Nothing changes while the mode is `OFF`.
- **With a campaign.** The two extras are added to 1x and the total is capped at 10x: 2x and 1.5x give 2.5x.
- **Which level counts.** The one the customer holds when the earn is accepted (`EarnService`). The earn
  checks it again inside its transaction, and a level that changed in between is a 409. A retry under the
  same key gets the points it was accepted with, even after the level changed.
- **Budget.** The extra points are in the estimate the issuance budget check sees.
- **Not counted toward the next level.** Each earn keeps the points only its level gave
  (`level_bonus_points`). The `POINTS_EARNED` rule counts points without them, or a level would help a
  customer reach the next one. A campaign's extra points still count.
- **On chain.** The earn command carries the campaign's and the level's boosts and ids. `credit_account::earn`
  adds them the same way (`combined_multiplier_bps`) and names both on `CreditEarned`, so Core's points
  equal the chain's.
- **On the transaction.** `loyalty_transactions` keeps the whole `multiplier_bps` and the level's id, name
  and own boost as they were, so a renamed or removed level doesn't change past earns.
- **In the sandbox.** A sandbox earn gets the same extra points as live, so a merchant's test sees live's
  points. It moves no one's level, and keeps no level on the sandbox transaction.

## Webhooks (OCT-429)

- `membership.level.changed`: once per real change of a customer's level, in the transaction that makes
  it (`recordChange`, and `removeLevel` for each holder of a removed level). Never for a check that
  keeps the level, a manual choice handed back, or a change of who set it, and not while the levels
  are off. A move down by a refund names the reversed earn (`reversedTransactionId`).
- `membership.settings.changed`: every save of the settings.
- Both are recorded with `audit: 'own'`: the settings save and a level set directly already write
  their own audit rows (`membership.settings_updated`, `member.level_set`).
