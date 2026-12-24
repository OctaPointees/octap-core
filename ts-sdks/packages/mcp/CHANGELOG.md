# Changelog

## Unreleased

## 0.8.0

Needs a Core that takes a campaign without `startsAt` (`@octap/contracts` 0.11.1): an older one refuses it
when the change is confirmed.

### Added

- `create_campaign` no longer needs `startsAt`: left out, the campaign starts when the user confirms it.
- `get_connection` returns `now`, the time of the call in the organization's time zone.

### Fixed

- A campaign or voucher "from today" failed at Confirm, because the model sent today at 00:00, which had
  passed. The tools now say to leave `startsAt` out, and refuse a passed `startsAt`, `endsAt` or `expiresAt`
  when the change is prepared, with the time now, so the model corrects it before the user sees a card.
- `update_voucher` no longer says a published voucher's dates may change, and refuses that change when it is
  prepared: Core always refused it at Confirm.

## 0.7.1

- Widens the `@octap/sdk` range to `^0.10.0`. No code change.

## 0.7.0

Needs `@octap/sdk` 0.9.0 or later. Removes tools, so check any persona that offered them.

### Changed

- `get_budget` returns earns waiting for a top-up (`awaitingEarns`, `awaitingPoints`), the top-up that
  sends them all (`topUpNeeded`) and the cap raise it needs first (`capRaiseNeeded`); `warningThreshold`
  is the highest of the Owner's alert percentages reached.

- The server instructions say a member's sign-in details (date of birth, gender, address, occupation,
  monthly income, marital status, marketing consent) are kept from the model, so it no longer answers that
  the member has none. No tool returns them; the user sees them on the member in the console.

### Removed

- `block_member`, `unblock_member`, `end_campaign` and `archive_campaign`: these changes need a code from
  the user's own sign-in email (core#229), so they are made in the OctaP console, never through an AI
  app. Core refused them anyway; the AI app now sends the user to the console instead of trying.

## 0.6.0

### Added

- `trace_key` (Owner and Business Developer): Core's Trace from one key (request id, transaction id, voucher
  copy id, serial, Sui digest or order reference), from the API call to the chain, the sealed day and the webhooks.
  It names the API key behind each write, never its id, and says when a write came through an AI app over MCP
  (`noCallBecause: MCP`). `list_sealed_records` and `verify_sealed_record` (Owner):
  the days sealed on Sui, and whether one still matches OctaP's stored copy of its seal (nothing is read from Sui; `@octap/verify` checks the chain). Console links open the trace (`request-log?trace=`) and the sealed day.
- Links to the Business console (`serve-http`, `OCTAP_CONSOLE_URL`): every successful answer carries a
  `consoleLinks` field (declared on its output schema): the members, vouchers, batches and campaigns it names
  and the page the read comes from; the session instructions ask the model to pass them on. Not for the
  dashboard assistant, which runs inside the console. Unset, there are no links and no card; contacts are
  hidden either way.
- Contacts hidden from every host over `serve-http` (until now, only from the dashboard assistant): every
  read tool shows `email` and `phoneNumber` as `[hidden]`, keeping its output schema. `find_member` still finds
  by email or phone; the user sees the contact in the console.
- The OctaP card, an MCP App (`ui://octap/card`) for hosts that draw them (Claude, Claude Desktop): buttons
  that open the console pages an answer links to, a card per member, and Confirm/Cancel for a prepared change. Offered with the
  console links only.
- Voucher offers on `create_voucher`, `update_voucher` and `import_vouchers`: `kind` (also `BUY_X_GET_Y`,
  `FREE_SHIPPING`, `FIXED_PRICE`, `CUSTOM`), `minOrderVnd`, `maxDiscountVnd`, `appliesTo`, `item`,
  `buyQuantity`, `getQuantity`, `priceVnd` and `benefit`, sent as the same `octap.benefit.v1` terms the
  console's voucher form writes. `discountType` is now optional for the four kinds without one. A plain
  discount is sent as before.
- `activate_voucher` tells a Business Developer to use `submit_voucher` when the organization requires
  approval, before preparing a change Core would refuse on confirm.
- `confirm_change` answers with `nextStep` (read a voucher or batch again before calling it live) and
  `batch` (the batch an import or a batch action made or changed).

## 0.5.0

Needs `@octap/sdk` 0.8.0 or later, and a Core with the console sandbox routes for the sandbox tools.

### Added

- `search_docs` and `read_doc`, and each docs page as a resource (`octap://docs/<path>`, `octap://docs/vi/<path>`)
  (OCT-433): the developer docs, from the same Markdown pages docs.octap.biz is built from, packed into
  `dist/docs-content` at build. Read-only, offered to every persona and over stdio; nothing reaches Core.
- `integrate_sdk` prompt (OCT-433), for Owners and Business Developers: checks the API key, the first
  request, the program, the webhook endpoint and a delivery, and says what is missing, who fixes it and
  which docs page to follow.
- `sandbox_earn`, `sandbox_redeem` and `reset_sandbox` (OCT-433), write tools for Owners and Business
  Developers: test points on the sandbox ledger under one of the organization's sandbox write keys, and a
  reset that Core audits. Nothing live moves. Creating a sandbox key stays in the console: its secret never
  goes through MCP. Needs a Core with the console sandbox routes.
- `environment` (`LIVE` or `SANDBOX`) on `search_request_logs`, `get_api_errors` and `get_api_usage`, and
  each key's `environment` in `list_api_keys` (OCT-433).

### Changed

- `get_audit_log` is offered to Business Developers too (OCT-433). Core shows them only API key, webhook
  endpoint, delivery and sandbox reset entries; it needs a Core that allows that read (older Cores answer 403).
- `integrate_sdk` sends the Developer to the console for a sandbox key, filters the first-request check to
  sandbox traffic, and offers a sandbox earn when the session may write (OCT-433).

## 0.4.0

Needs `@octap/sdk` 0.7.0 or later. Local (stdio) setups need no change.

### Added

- `set_webhook_endpoint_events` and `replay_webhook_deliveries` (OCT-429): choose the event types an
  endpoint receives (Owner), and queue again its failed deliveries since a time, up to 1,000 (Owner or
  Business Developer). Confirmed like other changes; needs a Core with `PATCH` and
  `POST .../webhooks/endpoints/:id/replay`.
- `preview_voucher_plan` (OCT-420): Core checks a voucher plan without creating it, with the most it can
  cost against an optional budget, the members of a group who can pay its points, and estimates from the
  organization's history. Read-only, for Owners and Business Developers; needs a Core with
  `POST .../analytics/voucher-plan`.
- `get_membership` and `get_member_level` (OCT-425): the organization's membership levels (mode, rule and
  its unit, with the organization's currency for a money rule, how customers move down, each level's
  target, extra points and customers), and 1 to 20 members' levels with how far each is from the next one,
  plus one member's level history. Read-only, for Owners and Business Developers, through the console
  client only. `find_member` takes a `levelId` and every member result (`find_member`, `get_member`,
  `get_members`) carries the member's level.

### Changed

- `serve-http` gives the dashboard assistant's tokens no `confirm_change` (OCT-422): it prepares
  changes, and the user confirms them in the console chat. Its write tools' descriptions, their
  `nextStep` and the session instructions tell the model to ask for the card's Confirm instead
  (`CreateServerOptions.confirmedBy: 'user'`); other hosts keep `confirm_change`.
- `serve-http` shows every `email` and `phoneNumber` as `[hidden]` to the dashboard assistant's tokens
  (client `octap-dashboard-assistant`), which send tool results to a third-party model, and any email
  address inside another string too, such as an audit actor label that falls back to a user's email.
  `hideContacts` is the projection it uses. Other hosts see contacts as before.

### Fixed

- `import_vouchers`, `activate_voucher_batch` and `activate_campaign_vouchers` keep their summary within the
  1,000 characters Core takes: a long list ends in "and N more". A 100-voucher import was refused before.

## 0.3.0

### Added

- Write tools over `serve-http` (OCT-314), offered only when the user ticks **Also allow it to make
  changes** at sign-in (`mcp:write`). Each change takes two calls: a tool such as `create_voucher`
  prepares it and returns a summary, and `confirm_change` makes it once the user agreed. Covers
  vouchers (including approve and reject for an Owner), voucher batches, campaigns, members (details,
  block, unblock), API keys (rename, revoke), the refund policy, settings, the organization display
  name and logo, and webhooks (test event, replay).
- Every request to Core names its tool call (`X-OctaP-MCP-Tool`, `X-OctaP-MCP-Call`), for the
  per-user trail of MCP tool calls (OCT-296). Core refuses a request with an MCP token that names
  none, so `serve-http` needs this version against a current Core.
- Program, campaign and integration reads: program analytics and insights, member summaries and
  segments, top members, the organization's transactions, request logs, API errors and usage.
- `export_csv` and `get_export`: CSV exports, in the background past the streaming limit.

### Changed

- Fewer, better-aimed tool calls: reads return what the next step needs (#127).
- Requires `@octap/sdk` ^0.4.0.

### Fixed

- Writes and exports now send the tool-call headers too. In the repository before this release
  only reads did, so Core refused every prepare, `confirm_change` and export with 400.
