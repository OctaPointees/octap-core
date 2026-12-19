# Licenses (OCT-329)

What an organization may use, and until when. Separate from points: a license never touches
customers' balances, vouchers or reversals.

## Model

- **`license_plans`**: the catalogue the System Admin manages. One row per tier (`TRIAL`, `STARTER`,
  `GROWTH`, `ENTERPRISE`): `monthlyPriceVnd` (an integer), the terms it is sold for
  (`termMonthsAllowed`), a fixed `durationDays` for the trial, and `entitlements`:
  `features` (`voucher.batches`, `voucher.approval`, `webhooks`, `mcp`, `assistant`, `sandbox`,
  `membership.levels`) and
  `limits` (`transactionsMonthly`, `members`, `apiKeys`, `teamMembers`, `assistantTokensMonthly`;
  `null` is no limit). `assistantTokensMonthly` (migration `0100`, 2026-12-20) caps the console
  assistant's AI tokens per license month: Starter 2,000,000, Growth 5,000,000, Enterprise 10,000,000
  since migration `0102`; a license granted before `0100` has none. See the assistant README. A plan
  is never deleted, only made inactive. `purchasable` plans need at least one term.
- **Shown price** (`list_price_vnd`, nullable): what the console shows as the monthly price when it
  isn't the one charged. Since migration `0099_plan_list_price` (Khánh, 2026-12-20) Starter charges
  9,000 VND a month and Growth 19,000 for real payments, shown at their earlier prices. Orders,
  payments and upgrade credit only ever use `monthly_price_vnd`.
- **`licenses`**: one organization's copy of a plan's entitlements from `starts_at` to `ends_at`,
  with how it came about (`TRIAL`, `MIGRATION`, `PURCHASE`, `ADMIN`). Editing a plan never changes a
  license already granted. The current license is the latest that has started.
- **State** is worked out from the dates (`infra/db/repositories/license-period.ts`), never stored: `ACTIVE` before
  `ends_at`, `GRACE` for `LICENSE_GRACE_DAYS` (7) after it, then `EXPIRED`.
- **License month**: usage resets every month from `starts_at`, not on the calendar month
  (`licensePeriod`; 31 January plus a month is the last day of February).

## Where licenses come from

- Migration `0046_licensing` (all of OCT-329: plans, licenses, the usage counter and the expiry notice column) seeds the four plans (sample prices and limits) and gives every
  `ACTIVE` or `SUSPENDED` organization a free Growth license for 12 months. One waiting for approval
  gets the trial when it is approved. Migration `0098_trial_without_assistant` takes the AI assistant
  off the trial plan (Khánh, 2026-12-20): it costs OctaP OpenAI tokens. Trials already granted keep it
  until they end.
- Migration `0102_retier_plans` moves each plan down a tier (Khánh, 2026-12-20): the trial gets what
  Starter had (voucher batches, webhooks, sandbox; 10,000 transactions, 5,000 members), Starter what
  Growth had (every feature, the AI assistant included; 50,000 / 50,000, 10 API keys, 10 team
  members, 2,000,000 assistant tokens), and Growth keeps every feature with more room (200,000 /
  200,000, 20, 20, 5,000,000). Prices don't change. It copies from the plans as they stand, so a
  System Admin's edits move down with them. Starter and Growth only gain, so the licenses on them in
  force, in grace or queued, and the orders waiting to be paid, get the new entitlements; a trial
  already granted keeps what it was given until it ends.
- Approving a `CREATE_ORGANIZATION` request grants the trial in the same transaction
  (`grantTrialLicense`), from the newest active trial plan. An organization that already has a license
  keeps it and gets no trial. Without an active trial plan the approval is refused with 409 and
  rolls back: an approved organization always has a license, since one without would have no limits.
  For the same reason the last active trial plan can't be turned off (`PATCH … { active: false }`
  answers 409). `insertLicense` copies the plan's entitlements. Only purchases (`PURCHASE`) store
  the plan's monthly price as the amount paid (`monthly_price_vnd`). Free licenses (`MIGRATION`,
  `ADMIN`, `TRIAL`) store zero.

## Routes

| Route | Who |
| --- | --- |
| `GET /v1/console/organizations/:organizationId/license` | Owner, Business Developer (403 otherwise) |
| `GET /v1/console/license-plans` | Any signed-in console user: the active, purchasable plans |
| `GET /v1/license-plans` | Anyone, no sign-in (octap.biz/plans): every active plan, the trial and Enterprise included, by tier, with only the price the console shows (`list_price_vnd`, else `monthly_price_vnd`) and no ids; `Cache-Control: public, max-age=300` |
| `GET /v1/license` | API key with `read` |
| `GET`, `POST /v1/platform/license-plans`; `PATCH …/:id` | System Admin |
| `GET`, `POST /v1/platform/organizations/:organizationId/license` | System Admin (404 for an unknown organization; `POST`: renew, below) |
| `GET /v1/platform/licenses` | System Admin: every organization's license and usage (OCT-346, below) |
| `GET /v1/platform/organizations/:organizationId/license/history` | System Admin: every license it had, with each month's transactions (OCT-346, below; audited) |

The license response is `{ organizationId, license, usage }`; `license` and `usage` are `null` for an
organization that has none. Usage counts the transactions accepted in the current license month (the
`license_usage` counter below), ACTIVE members who aren't blocked or unverified, ACTIVE API keys and
ACTIVE Owners and Business Developers. The license month is counted from `starts_at`; the last one
ends at `ends_at`, and once that has passed it stays the last month instead of rolling on.

## Enforcement (part 2)

All of it lives in `infra/db/repositories/license-enforcement.ts`, inside the caller's transaction.
An organization without a license is never limited. Refusals answer **402** with
`{ statusCode, code, message, ... }`:

- `LICENSE_LIMIT_REACHED` (`limit`, `used`, `allowed`): a limit is full. `allowed` is always the
  plan's limit, as the license read and `license.usage_threshold` report it; for transactions `used`
  is then past it by the extra 10%.
- `LICENSE_FEATURE_NOT_INCLUDED` (`feature`): the license lacks a feature.
- `LICENSE_EXPIRED`: the license is past its grace period (part 3, below).

**Transactions.** `license_usage` keeps one row per license and license month. Earn, POS reserve and
a paid voucher claim each take one with a single conditional `UPDATE … WHERE transactions < hard
limit`, so concurrent requests can't pass it; the hard limit is 110% of the plan's limit. A
transaction that fails on chain (earn, POS) or a POS hold that expires gives its count back to the
month it was accepted in. Both sides go by the transaction's own `created_at`, so they never disagree
about the month at its edge. A replay under the same idempotency key takes nothing. Crossing 80% and
100% records `license.usage_threshold` once per month each (webhook + console events, subject
`{ kind: 'license' }`).

**Resources.** Members (a new enrollment, or a member put back to `ACTIVE`; counting active members who aren't blocked or unverified), active API keys (sandbox ones too) and the team (Owners
and Business Developers: inviting, accepting, restoring a suspended one) stop at exactly 100%.
`requireLicenseCapacity` locks the license row before counting, so two adds racing for the last
place queue up.

**Features.** `@RequiresFeature(feature)` with `LicenseFeatureGuard` on a route, checked after the
caller is known to belong to the organization (an outsider still gets its 403):

| Feature | Where |
| --- | --- |
| `webhooks` | registering and re-enabling an endpoint |
| `voucher.batches` | creating and activating a batch (console and API key) |
| `assistant` | assistant messages, and each use of the assistant's token |
| `mcp` | issuing an MCP code, and each use of an MCP token |
| `voucher.approval` | turning the setting on (turning it off always works) |
| `sandbox` | every request with a sandbox key |
| `membership.levels` | saving the level settings, and setting or handing back a customer's level (console and API key). Reads and automatic moves go on. Earns get no extra points from a level, and are never refused for it |

What already exists keeps working (endpoints, batches, pending approvals); only new uses are refused.

## Expiry and renewal (part 3)

**Expired.** Once a license is past `endsAt` plus the 7-day grace, `takeLicenseTransaction` refuses
new transactions (earn, POS reserve, paid voucher claims) with 402 `LICENSE_EXPIRED`. That is the
only thing an expired license stops: confirmations and failures from the chain, reversals, POS
finalize, balances, free claims and vouchers customers already hold never pass through it, and the
features and other limits stay those of the last license. During the grace period nothing is
refused.

**Closing.** An organization giving notice before it closes (`closes_at` set) can't renew, so its
expired license doesn't refuse POS reserves and paid voucher claims: customers spend their points
until the closing date, at no charge (Hiếu 2026-12-18). It doesn't matter whether the license expired
before or after the approval. They count on the license's last month, whose hard limit still holds.
Earns are refused by the closing itself (409 `ORGANIZATION_CLOSING`). When the closing is cancelled,
or paused by a suspension, the 402 applies again.

**Notices.** `LicenseExpiryWorker` (worker process, at start and every
`LICENSE_EXPIRY_POLL_INTERVAL_MS`, 15 minutes) calls `LicensesRepository.recordExpiryNotices`,
which records `license.expiry_notice` (webhook + console events, subject `{ kind: 'license' }`) for
each organization's **latest** license at the step it has reached, worked out by
`licenseExpiryStage`:

| `stage` | When |
| --- | --- |
| `DAYS_30`, `DAYS_7`, `DAYS_1` | that many days before `endsAt`; skipped when the license is shorter (a 14-day trial gets 7 and 1) |
| `GRACE` | `endsAt` has passed |
| `EXPIRED` | the grace period is over |

`licenses.expiry_notice_stage` keeps the last step sent and only moves forward, with a conditional
update in the event's transaction (the enum's order is the step order). So a step is sent once even
with several workers. When steps passed unseen, only the current one is sent. A license that has a
later one (it was renewed) sends nothing more, unless the next license (the earliest later one no
upgrade replaced) lacks some of its features. Then the `DAYS_30`, `DAYS_7` and `DAYS_1` reminders
still go out, with `featuresLost` and `nextPlanName`, so the Owner hears before the day the features
stop. `GRACE` and `EXPIRED` never do: the next license starts on time. Archived and closing
organizations are skipped; after a cancelled closing, the next pass sends the current step. The pass reads
across organizations: an RLS exception, like the outbox trim.

**Renewal.** `LicensesRepository.renew` (`renewLicenseIn` in a caller's transaction) grants `months`
of a plan as a new license. On the same or a lower tier it follows the latest license from its
`endsAt` while that is active or in grace, and starts now once it has expired (`renewalStart`). Renewing early or during grace loses no day. Example, 3 months on a
license ending 1 December: renewed on 28 November or 5 December, the new one runs 1 December to
1 March; renewed on 20 December, 20 December to 20 March. The organization row is locked first, so
two renewals at once follow each other instead of overlapping. Each license keeps the entitlements
of its plan when granted and its own monthly counter.

**Upgrade.** A higher tier than the license in force (TRIAL < STARTER < GROWTH < ENTERPRISE), while
that license hasn't expired, starts now instead. What is left of the license in force and of any
renewal queued after it is valued at each license's stored monthly price paid and added to the new
license as whole days of the new plan, rounded down. Free licenses store zero, so their remaining days
add no bonus days. A purchase is charged the new plan's full price, so an order's amount never
depends on the day it is paid. The replaced licenses keep their dates and get
`replaced_by_license_id`: history only, never in force, never reminded of their end. Example:
Starter (990,000 a month) with 60 days left, upgraded to Growth (2,990,000) for 3 months: Growth
runs from now for 3 months and 19 days (990,000 × 60 ÷ 2,990,000 = 19.9). The new license starts a new
monthly counter.

`POST /v1/platform/organizations/:organizationId/license` `{ planId, months }` (System Admin,
`source: ADMIN`, an active plan that isn't the trial, 1–36 months) renews or upgrades by these rules
and records `license.granted` in the audit log (`kind`: NEW, RENEWAL or UPGRADE, the plan, months,
dates, bonus days and the licenses replaced). It answers the organization's license as it then
stands.

## Orders (OCT-330, part 1)

An Owner buys or renews by placing an order; the money comes by bank transfer, which SePay reports
(part 2). `license_orders` (RLS) holds:

- `amount_vnd`: the plan's `monthly_price_vnd` × `term_months`, worked out on the server. The body
  is `{ planId, termMonths }` only; any other field, an amount included, is a 400.
- `monthly_price_vnd`, `entitlements`: the plan as it was when the order was placed (see Payments).
- `payment_code`: `OCTAP` and 8 random digits, unique across every organization, so a transfer's
  content finds its order. A clash draws again.
- `status`: `PENDING`, `PAID` or `CANCELED`. An order can be paid for 24 hours; after that a
  `PENDING` one reads as `EXPIRED`, worked out from `expires_at` and never stored.

One order waits to be paid at a time. Placing the same plan and term again returns it; anything
else cancels it first, so an old QR code can't be paid by mistake. Both run with the organization's
row locked FOR UPDATE (the Owner check), so two orders placed at once queue up.

Each order carries its VietQR image, `https://qr.sepay.vn/img?acc=…&bank=…&amount=…&des=<code>`,
built from `SEPAY_BANK_ACCOUNT` and `SEPAY_BANK_CODE`. Until both are set, the routes answer 503.

| Route | Who |
| --- | --- |
| `POST /v1/console/organizations/:organizationId/license/orders` | Owner of an ACTIVE organization; the plan active and purchasable, `termMonths` one of its terms |
| `GET …/license/orders`, `GET …/orders/:orderId` | Owner; another organization's order is a 404 |
| `GET /v1/platform/license-orders` | System Admin; PENDING orders (expired ones too) across organizations or `?organizationId=`, newest first, at most 200: what a transfer that matched no order can pay |
| `POST …/orders/:orderId/cancel` | Owner; a PENDING order (expired or not), else 409 |

## Payments (OCT-330, part 2)

The money arrives by bank transfer; SePay watches the account and calls
`POST /v1/billing/sepay/webhook` (public, no login).

1. **Authenticate.** `X-SePay-Signature` must be `sha256=` and the hex HMAC-SHA256 of
   `{X-SePay-Timestamp}.{raw body}` with `SEPAY_WEBHOOK_SECRET`, compared in constant time, and the
   timestamp within 5 minutes. The API keeps the raw body (`rawBody: true` in `main.ts`) because
   SePay signs the exact bytes. A bad, stale or missing signature is a 401 and nothing is written;
   without the secret it's a 503, so SePay sends it again later.
2. **Record, then answer.** The transfer goes into `payment_transfers` once per SePay `id`
   (`ON CONFLICT DO NOTHING`), with the payload as sent, and the answer is `200 {"success": true}`
   at once, also for one already recorded. SePay counts anything else as a failure and resends it.
3. **Process later.** `PaymentTransferWorker` (worker, every `PAYMENT_TRANSFER_POLL_INTERVAL_MS`,
   5 s) takes RECEIVED rows one at a time with `FOR UPDATE SKIP LOCKED`
   (`PaymentTransfersRepository.processNext`). RECEIVED is the queue: a crash leaves the row for the
   next run.

Processing finds the order by SePay's `code`, or an `OCTAP` + 8 digits in `content` when SePay
extracted none, and locks the organization, then the order (the same order as placing one):

| Transfer | Outcome |
| --- | --- |
| Out of the account | `IGNORED` |
| No code, or a code no order has | `UNMATCHED` (`NO_CODE`, `UNKNOWN_CODE`) |
| Order paid, canceled, or past its 24 hours when the money moved | `UNMATCHED` (`ORDER_ALREADY_PAID`, `ORDER_CANCELED`, `ORDER_EXPIRED`), `license.payment_needs_attention` |
| Less than the order | `UNMATCHED` (`UNDERPAID`), `license.payment_needs_attention`, unless the order's earlier short transfers cover it (below) |
| Short, but with the order's earlier `UNDERPAID` transfers it covers the amount | `MATCHED`, all of them: the order is paid once, any extra in `overpaid_vnd` of this last transfer (the earlier ones 0, and they keep `UNDERPAID` as history); one `license.*` event |
| The order's amount or more | `MATCHED`: the order is `PAID`, the license granted (`renewLicenseIn`, `source: PURCHASE`, the order keeps `license_id`), any extra in `overpaid_vnd`; `license.upgraded` on a higher tier than the license in force (it starts now, with the days left added, see Upgrade above), `license.renewed` when it follows a license still in force, else `license.activated` |

**Topping up a short payment.** An Owner who underpays sends the difference with the same code. When a
transfer for a PENDING, unexpired order is short, the order's earlier `UNMATCHED`/`UNDERPAID`
transfers are added to it (each counted as `amount_vnd - refunded_vnd`: what was sent back does not
count). If together they reach the order's amount, the order is paid once and all of them become
`MATCHED`. An expired order adds nothing (`ORDER_EXPIRED`). The earlier transfers are locked with
`FOR UPDATE SKIP LOCKED`: the worker holds the current transfer, then the organization and the order,
while a System Admin's `pay`/`refund`/`ignore` locks its transfer first, so waiting on one the admin
holds could deadlock. That one is left out, and the admin deals with it.

**The order keeps the plan.** `license_orders` copies the plan's `monthly_price_vnd` and `entitlements`
when the order is placed, and a payment grants the license from that copy (the plan's id, and the
order's tier and name), not from the plan as it is when the money arrives. A System Admin editing the
plan within the 24 hours changes nothing for an order already placed; the license's stored monthly
price (which later decides upgrade credit) is the one paid.

All of it in one transaction per transfer, so an order is paid once even when two transfers for it
are processed at the same time. A failure inside it is undone (a savepoint) and the transfer is set
`UNMATCHED` (`PROCESSING_ERROR`), so it doesn't hold up the ones behind it. `payment_transfers` is
platform data: RLS on with no policy, read and written as the connection owner.

## Reconciliation and resolution (OCT-330, part 3)

**Reconciliation.** A webhook can fail to arrive (SePay down, Core deploying). `SepayReconcileWorker`
(worker, at start and every `SEPAY_RECONCILE_INTERVAL_MS`, 24 h) asks SePay's API v2
(`GET {SEPAY_API_BASE_URL}/transactions`, `SepayApiClient` in `infra/clients/sepay`) for the money
that came in over the last 72 hours, bar the last 30 minutes (left to their webhook), whose content
holds `OCTAP`, oldest first, every page. Pages are 400 ms apart (SePay allows 3 requests a second)
and a 429 waits its `Retry-After`. Each one Core lacks is recorded `RECONCILE`, `RECEIVED`, and the
transfer worker matches it like a webhook's. Nothing is kept between passes: reading a window again
records nothing new, and a day missed is caught by the next pass. Without `SEPAY_API_TOKEN` it is
off (logged at start); a Test mode token needs `SEPAY_API_BASE_URL=https://userapi-sandbox.sepay.vn/v2`.

**One transfer, two ids.** The webhook names a transfer with a number (`sepay_id`), the API with a
UUID (`sepay_transaction_id`); either may be missing, never both. Recording either way first looks
for the same transfer, by the id or by the bank's reference with the account, amount and direction
(without a reference: the time, amount and code), and adds the id it lacked instead of a second row.
`payment_transfers_reference_idx` is a partial unique index on `(account_number, transfer_type,
amount_vnd, reference_code)` where the reference is set, so a webhook retry and the reconciliation
recording the same transfer at the same moment leave one row: the insert's `ON CONFLICT DO NOTHING`
makes the second one report "already recorded". Without a reference only the lookup guards it, and a
duplicate can't pay an order twice: processing pays a PENDING order only.

**The System Admin's resolution.** `/v1/platform/payment-transfers` (System Admin only):

| Route | Does |
| --- | --- |
| `GET` `?status=&cursor=&limit=` | Transfers newest first; `status` defaults to `UNMATCHED`, `ALL` for every one |
| `GET /:transferId` | One transfer, SePay's payload (`raw`) and every action on it |
| `POST /:transferId/pay` `{ orderId?, reason }` | An `UNMATCHED` transfer pays an order as if it had matched: `orderId` (a wrong code), or the order it was matched to (late, or short and accepted). The order must be `PENDING`; 409 when paid or canceled. Same license and `license.*` event as a match; the transfer keeps its `reason` |
| `POST /:transferId/refund` `{ amountVnd, reason, bankReference? }` | Records money sent back outside OctaP (SePay can't refund): at most what is left of an `UNMATCHED` transfer (all of it makes it `REFUNDED`), or of a `MATCHED` one's `overpaid_vnd`. `refunded_vnd` adds up |
| `POST /:transferId/ignore` `{ reason }` | Sets an `UNMATCHED` transfer aside as not OctaP's: `IGNORED` |

Every action needs a reason, is recorded in `payment_transfer_actions` (inserted only, with the
System Admin and what they did), and, when the transfer has an organization, in its `audit_log`
(`payment_transfer.paid`, `.refunded`, `.ignored`): `audit_log` can't hold a transfer with no
organization. `pay` locks the transfer, then the organization, then the order, the worker's order.

## The System Admin's view (OCT-346)

`GET /v1/platform/licenses` lists every organization that isn't archived, with its license in force
(`license: null` and `state: NONE` for one that never had a license: it is never limited, but it is
listed) and its use of each limit:

- `used`: transactions are the current license month's counted ones (accepted, less those that
  failed after: the `license_usage` counter); members, API keys and team members are counted as they
  stand, as `GET …/license` counts them.
- `percent` = `floor(used × 100 / allowed)`. Rounded down, so 80 is reached exactly when the 80%
  warning goes out (`used ≥ ceil(allowed × 80%)`): 799 of 1000 is 79, 800 is 80. Transactions can
  reach 110; the rest stop at 100. A `null` limit has a `null` percent.
- `usagePercent`: the highest of the four, used to filter and sort.

Filters: `state` (ACTIVE, GRACE, EXPIRED, NONE), `tier`, `expiresWithinDays` (ACTIVE licenses whose
`daysLeft` is at most that), `minUsagePercent`. `sort`: `daysLeft` (soonest end first, the
default) or `usage` (highest first); organizations without a license come last. `limit` (1 to 100,
50 by default) and `offset`, with `total` across all pages.

It is one query: each organization's current license through a lateral join (the rule of
`licenseInForce`), that license month's `license_usage` row matched by its stored bounds, and the
members, keys and team counted per organization. The percentages are worked out in SQL, so filters
and sorting apply before the page is cut. It is a list across organizations, so it isn't audited
(OCT-352).

`GET /v1/platform/organizations/:organizationId/license/history` lists every license the
organization had, newest first, upgraded-away ones included (`replacedByLicenseId`), each with its
license months from `license_usage`: the counted transactions and when the 80% and 100% warnings
went out. A month appears once a transaction was counted or a request refused in it (a refusal alone
creates the month's row, with no transactions). Members, API keys and team members
are counted live, so they have no history. It reads one organization's own records, so it records
`platform.license_history.read` in that organization's audit log; 404 for an unknown organization.

### Refusals (part 3)

A request refused with 402 is counted on the license month in force, by what it stopped:

- `license_usage.refused_transactions`: a transaction turned away, at 110% of `transactionsMonthly`
  (`LICENSE_LIMIT_REACHED`) or past an expired license's grace (`LICENSE_EXPIRED`). The business
  is turning customers away.
- `license_usage.refused_resources`: one more member, API key or team member refused at 100%.

`last_refused_at` is the latest of either. A missing feature (`LICENSE_FEATURE_NOT_INCLUDED`)
isn't a used-up quota and isn't counted. An expired license keeps counting on its last month.

The error is thrown inside the request's transaction, which rolls back, so the count can't be
written there: `LicenseLimitError` carries the organization's id (never in the response), and
`LicenseRefusalInterceptor` counts it in its own transaction once the request has failed, then
rethrows the same 402. A count that can't be written is logged; the client still gets its 402.

The month's first refused transaction records the internal event `license.limit_refused` (never a
webhook): an `ACTION` in the Owner's console and a `WARNING` in the platform feed. Later ones only
count, and a refused resource only counts: whoever tried got the 402 in the console already.
`license.usage_threshold` at 100% also reaches the platform feed now (80% stays with the Owner);
expiry (`license.expiry_notice` at GRACE and EXPIRED) already did (OCT-30). The list shows
`refusedThisMonth` and the history each month's `refused`, both as `{ transactions, resources }`,
and `lastRefusedAt`.

## Not yet

The console screens (OCT-331/332). Refunds are made by hand at the bank and only recorded here.
