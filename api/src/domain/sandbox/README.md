# Sandbox

Sandbox mode (OCT-297): a developer tests an integration with a SANDBOX key and nothing real
changes. No real member's balance moves, nothing is sent to the chain, no webhook fires.

## The boundary

- **Keys.** `api_credentials.environment` is `LIVE` or `SANDBOX`, fixed at issue. Sandbox keys
  start `octap_test_`. The console issues them (`environment: "SANDBOX"`); since a sandbox key
  cannot change anything real, a Business Developer may create and manage a sandbox `write` key.
- **Routes.** `ApiKeyGuard` refuses a sandbox key on every non-GET route not marked
  `@SandboxSupported()`, with 403 `SANDBOX_NOT_SUPPORTED`. Closed by default: a new write route
  is unavailable to sandbox keys until someone decides what it does in sandbox.
- **Data.** Sandbox writes go only to `sandbox_credit_balances`,
  `sandbox_loyalty_transactions` and `sandbox_voucher_ownerships`. They are separate tables, not flags on the live ones, so no
  live read needs a filter and no live write can be pointed at a sandbox row by mistake.
  `SandboxRepository` writes nothing else: no `credit_ownerships`, `loyalty_transactions`,
  `operations` or `organization_events`.

## The license

The sandbox is a license feature (`sandbox`, OCT-329). Without it a sandbox key is refused on every
call (402 `LICENSE_FEATURE_NOT_INCLUDED`, `ApiKeyGuard`), the console can't issue one, and the
console's earn and redeem below are refused the same way. Reading the sandbox and resetting it stay
open, so an organization whose license lost the sandbox can still see and clear what it left.

## What a sandbox key can do

| Route | In sandbox |
| --- | --- |
| `POST /v1/credits/earn` | Same checks as live (member, program, `earnBps`, a named campaign and its multiplier (OCT-340), the 0-point rule, idempotency with 409 on a changed payload). CONFIRMED at once with a synthetic `sandbox_…` digest; the points are credited to the sandbox balance. The issuance budget is neither checked nor spent. |
| `POST /v1/credits/redeem/reserve` | Same checks as live; holds the points in the sandbox balance (400 when it cannot cover them). Returns a `sandbox_…` digest and placeholder bytes. No Enoki. |
| `POST /v1/credits/redeem/finalize` | Public, like live. A `sandbox_…` digest settles on the sandbox ledger with any non-empty signature. `@octap/browser-sdk`'s `signTransaction` recognises the placeholder bytes and answers `'sandbox'` without asking the signing frame, so a store's checkout runs unchanged. An unsigned hold is released after 30 minutes, like a live one. |
| `POST /v1/credits/transactions/:id/reverse` | Role gaps (Hiếu 2026-12-21). A CONFIRMED sandbox earn or redemption, once (`reverses_transaction_id` is unique), the same key replaying. An earn only while the member's sandbox balance, less what is held, covers it (the sandbox has no buckets); a voucher claim by its copy's refund policy, as live, an unused copy CANCELLED. |
| `POST /v1/rewards/vouchers/:id/claim` | Role gaps. The live voucher's checks (active, started, not ending too soon, not sold out, the per-member limit counted over sandbox copies), the voucher read only: no unit of stock is taken. A paid claim holds its points behind a PENDING sandbox redemption and answers a `sandbox_…` digest and placeholder bytes, settled by `POST /v1/credits/redeem/finalize` with any signature (the copy then turns AVAILABLE; released unsigned after 30 minutes, it is CANCELLED). A free claim is AVAILABLE at once. Serials start `SANDBOX-`. There is no sandbox grant. |
| `POST /v1/rewards/vouchers/use`, `…/use/finalize` | Role gaps. 1–5 of one member's sandbox copies, AVAILABLE and before their deadline; a `sandbox_…` digest that any signature finalizes (`…/use/finalize` routes on it). A live serial is unknown to a sandbox key. A new key replaces an unsigned use, as live; one left unsigned for 30 minutes is dropped. |
| `GET /v1/rewards/claims/:id`, `GET /v1/rewards/members/:id/vouchers` | The sandbox copy, and the member's sandbox copies. |
| `POST /v1/credits/redeem/:id/cancel`, `POST /v1/rewards/vouchers/use/cancel` | Role gaps. A sandbox redemption or paid claim still waiting for a signature is released (its copy CANCELLED); a prepared use is dropped. Once settled it is a 409, as live. A use can be cancelled once: cancelling it again is a 404 in the sandbox. |
| `POST /v1/identity/verify` | Live and read-only: it only reads the customer (a POST so the ID token stays out of the URL). |
| `GET /v1/credits/members/:id/balance`, `…/transactions` | The member's sandbox balance and sandbox history. `creditAccountId` is `null` until the member's first sandbox earn, then `sandbox_<memberId>`: no object on Sui, but a store that, as live, lets a customer redeem only once their account is open sees it open. |
| `GET /v1/credits/transactions` | The organization's sandbox history, as the console's Sandbox view reads it: `type`, `status`, `memberId`, `credentialId` (the sandbox key a row was made under), `campaignId`, `from`/`to`. A sandbox earn records the campaign whose boost applied, named or applied on its own, as live. A sandbox row's `ledger` and `blockchainTransactionId` are `null`: nothing reached the chain. |
| Other GET routes | Live data, read-only. That includes the other on-chain evidence routes (`…/program`, `…/members/:id/reconciliation`, OCT-334): the sandbox has no chain to give evidence of, so they show the live ledger. |
| Every other write | 403 `SANDBOX_NOT_SUPPORTED`. |

Every sandbox response carries `isSandbox: true`. Live responses do not have the field.

## Webhook test event

Sandbox writes record no events, so a developer checks their endpoint with
`POST /v1/console/organizations/:id/webhooks/endpoints/:endpointId/test` (Owner or Business
Developer) instead, with a body `{ "message": "…" }` (1–500 characters) that the event carries as
`data.message`: one `webhook.test` event, delivered to that endpoint only and signed like any other.
It is tried once, without retries, and cannot be replayed: to try again, send another. One per
endpoint every 10 seconds; sooner is a 429 with `Retry-After`.

## From the console and MCP (OCT-433)

An Owner or a Business Developer can drive the sandbox without holding the key's secret, from the
console or through MCP (`sandbox_earn`, `sandbox_redeem`, `reset_sandbox`, once the user confirms):

| Route | What it does |
| --- | --- |
| `POST /v1/console/organizations/:id/sandbox/members/:memberId/earn` | `{ purchaseAmount, campaignId?, idempotencyKey?, credentialId? }`. A sandbox earn, as `POST /v1/credits/earn` with a sandbox key. |
| `POST /v1/console/organizations/:id/sandbox/members/:memberId/redeem` | `{ pointsAmount, discountAmount, currency, orderReference?, idempotencyKey?, credentialId? }`. A sandbox reserve and finalize at once: there is no customer device to sign. |
| `GET /v1/console/organizations/:id/sandbox/transactions` | The sandbox history across members, newest first, for the console's Live/Sandbox switch on Transactions. Same paging and filters as the live `GET …/transactions` (`type`, `status`, `memberId`, `campaignId`, `credentialId`, `from`/`to`). Releases the organization's abandoned holds first. Anyone on the team may read it. |
| `GET /v1/console/organizations/:id/sandbox/members/:memberId/balance` | The member's sandbox balance, as `GET /v1/credits/members/:id/balance` with a sandbox key. Anyone on the team may read it. |
| `DELETE /v1/console/organizations/:id/sandbox` | Deletes every sandbox balance, transaction and voucher copy of the organization, pending holds included, and records `sandbox.reset` in the audit log (target `sandbox`, the counts in `changes`). Live data is untouched. |

`ConsoleSandboxService` runs earn and redeem through `SandboxCreditsService` as one of the
organization's active sandbox **write** keys: the one named by `credentialId`, or the newest. A
sandbox row always names a key. With none, the route answers 409: create one in the console first.
Issuing a key stays console-only, also for MCP: its response carries the secret
(`domain/mcp-auth/README.md`). Earn and redeem need the license's sandbox (see The license).
