---
title: MCP tools and prompts
description: Read and write tools, persona permissions, inputs, outputs and built-in prompts exposed by @octap/mcp.
---

Tools in `@octap/mcp` are read-only, unless a signed-in user allows changes ([write tools](#write-tools-serve-http-only-when-the-user-allows-changes)). Every tool declares an output schema and returns structured content alongside JSON text.

## Mode & persona availability

- **Local stdio (`octap-mcp` with API key):** exposes the 3 member tools (`get_member_balance`, `list_member_transactions`, `list_member_vouchers`) and the 2 docs tools (`search_docs`, `read_doc`).
- **Remote HTTP (`octap-mcp serve-http` with Console Google OAuth):** exposes tools and prompts based on the signed-in user's persona in the bound organization.

| Persona | Tools | Prompts |
| --- | --- | --- |
| **Business Developer** | 42 tools (`get_connection`, `get_organization`, `get_sign_in_origins`, `find_member`, `get_member`, `get_member_balance`, `list_member_transactions`, `list_member_vouchers`, `list_vouchers`, `get_voucher`, `list_voucher_batches`, `get_voucher_batch`, `list_campaigns`, `get_campaign`, `get_program`, `get_budget`, `list_api_keys`, `list_webhook_endpoints`, `list_webhook_deliveries`, `list_transactions`, `get_program_analytics`, `search_request_logs`, `get_request_log`, `get_api_errors`, `get_api_usage`, `get_program_insights`, `get_voucher_performance`, `get_campaign_performance`, `get_member_segments`, `get_member_summary`, `top_members`, `list_member_segment`, `get_members`, `get_membership`, `get_member_level`, `preview_voucher_plan`, `export_csv`, `get_export`, `search_docs`, `read_doc`, `get_audit_log`, `trace_key`) | `find_customer`, `check_member_transactions`, `summarize_member`, `review_api_keys`, `check_webhooks`, `integrate_sdk` |
| **Business Owner** | All 42 Developer tools + 7 Owner tools (`get_refund_policy`, `get_refund_policy_history`, `list_staff`, `list_invitations`, `list_mcp_tool_calls`, `list_sealed_records`, `verify_sealed_record`) | All 6 Developer prompts + 3 Owner prompts (`review_pending_vouchers`, `check_budget`, `review_console_access`) |

Core re-checks the organization, the write rules, and the persona on every HTTP request.

---

## Member tools (stdio & `serve-http`)

### `get_member_balance`

| Input | Type | Notes |
| --- | --- | --- |
| `memberId` | UUID | Required (omitted automatically when `resolveMemberId` is configured) |

Returns `confirmedBalance`, `pendingEarn`, `pendingRedemption`, `lifetimeEarned`, `lifetimeRedeemed`, `asOfCheckpoint`, `observedAt` and `stale`. Matches [`getBalance`](/reference/node/credits/).

### `list_member_transactions`

| Input | Type | Notes |
| --- | --- | --- |
| `memberId` | UUID | Required (omitted when `resolveMemberId` is set) |
| `limit` | 1–50 | Default `20` |
| `cursor` | string | Optional `nextCursor` from previous page |

Returns `{ transactions, nextCursor }`, newest first. Each transaction includes `transactionId`, `type`, `status`, `pointsAmount` (`null` until settled), `estimatedPoints`, `purchaseAmount`, `blockchainDigest`, `createdAt` and `updatedAt`. See [status values](/reference/status-values/).

### `list_member_vouchers`

| Input | Type | Notes |
| --- | --- | --- |
| `memberId` | UUID | Required (omitted when `resolveMemberId` is set) |
| `limit` | 1–50 | Default `20` |
| `cursor` | string | Optional `nextCursor` from previous page |

Returns the member's vouchers with `ownershipId`, `voucherId`, `title`, `status`, `claimedAt`, `redeemedAt` and `expiresAt`. **Serial codes are never returned.**

---

## Console tools (`serve-http` only)

### Session & organization

| Tool | Persona | Inputs | What it returns |
| --- | --- | --- | --- |
| `get_connection` | Developer, Owner | None | Bound organization (`id`, `name`, `slug`), persona, signed-in user, token `expiresAt`, time zone, currency and the time `now` |
| `get_organization` | Developer, Owner | None | Display & legal name, `organizationType`, `status`, `voucherApprovalRequired`, `logoUrl` (no tax/identity numbers) |
| `get_sign_in_origins` | Developer, Owner | None | The web origins whose pages may receive a customer's sign-in (a page not on the list gets 403 at sign-in). Read-only: the list changes only in the console |
| `get_budget` | Developer, Owner | None | Remaining points budget, share used, low-budget warning, lowest shard, recent top-ups |
| `list_api_keys` | Developer, Owner | None | Key `name`, `keyPrefix`, `scopes`, `status`, `environment` (`LIVE` or `SANDBOX`), `createdAt`, `lastUsedAt` (never raw keys or hashes) |

### Members

| Tool | Persona | Inputs | What it returns |
| --- | --- | --- | --- |
| `find_member` | Developer, Owner | `query` (name/email/phone), `status`, `levelId` (from `get_membership`), `limit` (1–50), `cursor` | Paged member profiles (`items`, `nextCursor`), each with its membership level, and member UUIDs for other member tools |
| `get_member` | Developer, Owner | `memberId` (UUID), optional flags to include recent transactions and vouchers | Member profile, status, points balance, and optional transactions/vouchers (serial codes omitted) |
| `get_membership` | Developer, Owner | None | Membership levels: mode (`OFF`, `OCTAP`, `OWN_CODE`), the rule and its unit (points, money in the organization's currency, purchases), how customers move down, and each level's target, extra points and customers now |
| `get_member_level` | Developer, Owner | `memberIds` (1–20 UUIDs), `includeHistory` (one member only) | Each member's level and how far they are from the next one, closest first; with one member, their latest level changes (who and why, never a user id) |

### Vouchers & batches

| Tool | Persona | Inputs | What it returns |
| --- | --- | --- | --- |
| `list_vouchers` | Developer, Owner | Optional `status` (e.g. `PENDING_APPROVAL`, `DRAFT`, `ACTIVE`), search query, `limit`, `cursor` | Reward catalog with status, points cost, discount, supply left and dates |
| `get_voucher` | Developer, Owner | `voucherId` (UUID) | Full voucher details, latest approval request, and rejection reason if rejected |
| `list_voucher_batches` | Developer, Owner | Optional `limit`, `cursor` | Imported voucher batches with status counts |
| `get_voucher_batch` | Developer, Owner | `batchId` (UUID) | Batch details and its vouchers |
| `list_campaigns` | Developer, Owner | Optional `status`, `live`, `includeArchived` | Campaigns with their window, earn boost (`multiplier`), whether the boost is live now, and whether they are `over` |
| `get_campaign` | Developer, Owner | `campaignId` (UUID) | One campaign and its vouchers |
| `get_program` | Developer, Owner | None | Earn rate, how long points last, and whether the on-chain policy matches |

### Webhooks, governance & staff

| Tool | Persona | Inputs | What it returns |
| --- | --- | --- | --- |
| `get_refund_policy` | Owner | None | Current policy (`version`, `allowUnused`, `allowExpired`, `allowRedeemed`, `restockUnused`, `refundWindowDays`, `reason`) |
| `get_refund_policy_history` | Owner | Optional `beforeVersion`, `limit` | Earlier policy versions, newest first, with `nextBeforeVersion` |
| `list_webhook_endpoints` | Developer, Owner | None | Configured endpoints (`id`, `url` without query string, `description`, `status`, `createdAt`; signing secrets omitted) |
| `list_webhook_deliveries` | Developer, Owner | Optional `status` (`PENDING`, `DELIVERED`, `DEAD_LETTER`), `endpointId`, `limit`, `cursor` | Recent deliveries with attempts, `lastResponseStatus`, `lastError`, and `nextAttemptAt` |
| `list_staff` | Owner | None | Staff with Console access (`name`, `email`, `persona`, `status`: active or suspended) |
| `list_invitations` | Owner | None | Console invitations (`email`, `role`, `status`, `expiresAt`; invitation tokens/links omitted) |

### Program & integration insights

| Tool | Persona | What it answers |
| --- | --- | --- |
| `list_transactions` | Developer, Owner | The organization's points transactions, filtered by type, status, member or dates, paged |
| `get_program_analytics` | Developer, Owner | Points earned, redeemed and reversed; active vs enrolled members; voucher claims, redemptions and expiries; daily trend |
| `top_members` | Developer, Owner | Members with the most points earned or redeemed, transactions, or balance |
| `list_member_segment` | Developer, Owner | Members who hold points and never redeemed, inactive members, and new members, with a total |
| `preview_voucher_plan` | Developer, Owner | Checks a voucher plan without creating anything: every rule Core would refuse it for, the most it can cost against an optional budget, how many members of a group can already pay its points, and how many vouchers get used, from the organization's history |
| `search_request_logs`, `get_request_log` | Developer, Owner | API calls by time, status, route or key environment (`SANDBOX`, `LIVE`), and one call by its request id |
| `get_api_errors` | Developer, Owner | Failing calls grouped by route, status and error; `environment` narrows them to sandbox or live keys |
| `get_api_usage` | Developer, Owner | Requests, error rate and latency per category, route and API key |
| `get_audit_log` | Developer, Owner | Who did what, newest first. The Owner reads every entry; a Business Developer only API key, webhook endpoint, delivery and sandbox reset entries (Core filters them) |
| `trace_key` | Developer, Owner | Follows one fact from a single key (request id, transaction id, voucher copy id, serial, Sui digest or order reference): the API call and key behind each chain write, its chain status, the sealed day it is in, and every webhook delivery. Several matches come back as choices |
| `list_sealed_records` | Owner | Owner only: the days OctaP sealed on Sui, with how many transactions, audit entries and voucher writes each holds, and whether it is archived on Walrus |
| `verify_sealed_record` | Owner | Owner only: Core recomputes one sealed day from today's records and says whether it still matches OctaP's stored copy of the seal (nothing is read from Sui; `@octap/verify` checks the chain), and which sections differ if not |

### Developer docs

| Tool | Persona | What it answers |
| --- | --- | --- |
| `search_docs` | Developer, Owner (and stdio) | The best pages of these docs for a question, with an excerpt and the page's URL; `locale` `en` or `vi` |
| `read_doc` | Developer, Owner (and stdio) | One page as Markdown, by its path (e.g. `guides/receive-webhooks`). Each page is also a resource, `octap://docs/<path>` (`octap://docs/vi/<path>` in Vietnamese) |

## Write tools (`serve-http`, only when the user allows changes)

When a host asks for the `mcp:write` scope, Core's sign-in page shows an **Also allow it to make changes** box, unticked by default. Only if the user ticks it do these tools appear; otherwise the connection stays read-only and Core refuses every write.

Each change takes two steps. The tool named for it only **prepares** the change and returns a summary and a `confirmationId`; nothing changes yet. **`confirm_change`** makes it, after the user agreed. A confirmation works once, for that exact request, within 5 minutes, and a retry with the same id returns the first result instead of changing anything twice. Core checks the persona again on the write and records it in the audit log as the user.

| Tool | Prepares | Owner | Developer |
| --- | --- | --- | --- |
| `create_voucher` | A new draft voucher | ✅ | ✅ |
| `update_voucher` | Field changes (Developer: drafts only) | ✅ | ✅ |
| `submit_voucher` | Send a draft to an Owner for approval | — | ✅ |
| `withdraw_voucher` | Take a submitted voucher back to draft | ✅ | ✅ |
| `activate_voucher` | Publish a draft, or resume a paused voucher | ✅ | where Core allows |
| `pause_voucher` | Stop new claims | ✅ | — |
| `approve_voucher`, `reject_voucher` | Decide a voucher waiting for approval | ✅ | — |
| `import_vouchers` | Up to 100 vouchers as one draft batch; existing codes are reported, not overwritten | ✅ | ✅ |
| `activate_voucher_batch` | Publish a batch's draft and waiting vouchers, as the user saw them | ✅ | ✅ (goes to an Owner when approval is on) |
| `pause_voucher_batch`, `resume_voucher_batch` | Stop or restart claims on a batch | ✅ | — |
| `archive_voucher_batch` | Put a batch away; live vouchers stay live | ✅ | ✅ |
| `create_campaign` | A new draft campaign: a window (without `startsAt`, it starts when the user confirms), and an earn boost or none | ✅ | ✅ |
| `activate_campaign`, `pause_campaign`, `resume_campaign` | Approve, pause or resume a campaign (ending or archiving one is done in the console) | ✅ | — |
| `activate_campaign_vouchers`, `archive_campaign_vouchers` | A campaign's vouchers, like a batch; refused once the campaign is over | ✅ | ✅ |
| `pause_campaign_vouchers`, `resume_campaign_vouchers` | Stop or restart claims on a campaign's vouchers | ✅ | — |
| `update_member_details` | A member's metadata | ✅ | — |
| `rename_api_key`, `revoke_api_key` | By key prefix; creating a key is never offered (its secret would land in the chat) | ✅ | ✅ read-only keys |
| `set_refund_policy` | A new policy version from the current one, showing only what changes | ✅ | — |
| `set_voucher_approval_required` | Owner approval of Developers' vouchers on or off | ✅ | — |
| `update_organization_display` | Display name or logo (legal details go through the System Admin) | ✅ | — |
| `enable_webhook_endpoint`, `disable_webhook_endpoint` | Start or stop sending events to an endpoint; registering one or rotating its secret is never offered | ✅ | — |
| `replay_webhook_delivery` | Send a failed delivery again | ✅ | ✅ |
| `set_webhook_endpoint_events` | Choose which event types an endpoint receives, or every type | ✅ | — |
| `replay_webhook_deliveries` | Send again every failed delivery of an endpoint since a time | ✅ | ✅ |
| `send_test_webhook` | A `webhook.test` event with your message to one endpoint, tried once | ✅ | ✅ |
| `sandbox_earn` | Test points for a member on the sandbox ledger, under a sandbox write key. Nothing real moves | ✅ | ✅ |
| `sandbox_redeem` | Spends a member's test points for a discount, reserved and settled at once | ✅ | ✅ |
| `reset_sandbox` | Deletes every test balance and sandbox transaction; recorded in the audit log | ✅ | ✅ |
| `confirm_change` | Makes a prepared change | ✅ | ✅ |

---

## Built-in prompts (`serve-http`)

MCP hosts can surface these prompts directly to users:

| Prompt | Persona | Arguments | Purpose |
| --- | --- | --- | --- |
| `find_customer` | Developer, Owner | `who` (name, email or phone) | Look up a customer and summarize their status |
| `summarize_member` | Developer, Owner | `memberId` | Summarize balance, recent points activity and vouchers held |
| `check_member_transactions` | Developer, Owner | `memberId` | Find pending or failed points transactions for debugging |
| `review_api_keys` | Developer, Owner | None | Spot unused, stale, or write-scoped API keys |
| `review_pending_vouchers` | Owner | None | List vouchers awaiting Owner approval and key checks before approving |
| `check_budget` | Owner | None | Check remaining points budget and whether a top-up is needed |
| `check_webhooks` | Developer, Owner | None | Group failed/retrying webhook deliveries by endpoint and identify likely causes |
| `review_console_access` | Owner | None | Review active/suspended staff and pending invitations |
| `draft_voucher` | Developer, Owner (with `mcp:write`) | `description` | Turn a sentence into a draft voucher, confirming before it is created |
| `program_summary` | Developer, Owner | `days` (optional, default 7) | How the program did, compared with the period before |
| `debug_integration` | Developer, Owner | None | Failing API calls grouped by cause, with the likely fix |
| `integrate_sdk` | Developer, Owner | None | Checks the integration step by step (API key, first request, program, webhook endpoint, a delivery) and says what is missing, who fixes it, and which docs page to follow |
| `decide_pending_vouchers` | Owner (with `mcp:write`) | None | Approve or reject each voucher waiting for approval, one at a time, confirming each |
