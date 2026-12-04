# Membership levels (OCT-408)

Each organization makes its own levels (Silver, Gold, …) in one of three modes: `OFF` (the default),
`OCTAP` (OctaP runs them) or `OWN_CODE` (the business's server sends each customer's level).

| Who | Routes |
| --- | --- |
| Owner | `PUT /v1/console/organizations/:organizationId/membership`, `POST …/preview`, `PUT …/members/:memberId/level`, `DELETE …/members/:memberId/level/manual` |
| Owner, Business Developer | `GET …/membership`, `GET …/membership/templates`, `GET …/members/:memberId/level`, `GET …/level/history` |
| API key | `GET /v1/membership`, `GET /v1/membership/members/:memberId` (`read`), `PUT …/level` (`write`) |
| Customer | `POST /v1/membership/me` with their customer token: their own level only |

Membership levels are the `membership.levels` license feature: Trial, Growth and Enterprise, not
Starter. Without it, every change above is a 402 `LICENSE_FEATURE_NOT_INCLUDED`. Reads, the preview and
automatic moves go on, so a downgraded organization keeps its levels.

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
Lock order: the settings row, then the customer's row.

Every change is a `membership_level_changes` row: who, when, why, and the rule with its numbers. The preview
puts every customer through the worker's own rule (`indexAfterCheck`), so it matches what saving does.

Settings changes and levels set by hand are also in the audit log. Automatic moves are only in the history.
