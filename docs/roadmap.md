# Feature roadmap

This file is the single place that lists planned work. The source tree only contains code that
runs; there are no empty placeholder classes. If a feature is not under **Implemented**, it does
not exist yet, whatever the design documents say.

When you start an item, create its folder/files following [the implementation guide](implementation-guide.md),
then move the row to **Implemented** in the same pull request.

## Implemented

| Feature | Where |
| --- | --- |
| PostgreSQL (Supabase) connection, Drizzle schema, first migration, RLS helper | api/src/infra/db; api/db/postgres/migrations |
| Earn from purchase amounts, customer-signed POS redeem, balance and transaction history | api/src/domain/credits; api/src/api/rest/credits.controller.ts |
| Voucher create/publish/list/get/claim/grant, customer-signed use, member vouchers. Terms are frozen on-chain and each customer's voucher is a record in their `CreditAccount` (OCT-279). A per-voucher `perMemberLimit` caps how many one member may hold, null for no limit, and `validForDays` makes each customer's voucher usable N days from its issue, capped by `expiresAt` (OCT-291). Organizations may require an Owner's approval before a Business Developer's or an API key's voucher goes live (`PENDING_APPROVAL`, OCT-59); the Owner approves, rejects or (while approval is required) activates only the version they reviewed, with a submission's terms kept as submitted, and every voucher records who created it and who took it live (OCT-324). Voucher batches: up to 100 vouchers created as one DRAFT batch with a `dryRun` preview and per-item results keyed by `code` (`created`/`unchanged`/`conflict`/`replaced`/`error`), then activated (an Owner's activation also approves), paused, resumed or archived (drafts become `ARCHIVED`) together, with an API key or from the console (OCT-303). A used voucher can be reissued once as a new one of the same kind, such as for a booking cancelled in time (`POST /v1/rewards/claims/:id/reissue`, OCT-263): a grant with no points, stock or per-member slot, never for a voucher whose points were refunded, and a reissued voucher can't be refunded | api/src/domain/rewards; api/src/api/rest/rewards.controller.ts; contracts/sui/sources/voucher_terms.move |
| Voucher expiry: `EXPIRED` is written once a deadline passes, a customer's voucher (`AVAILABLE → EXPIRED`, `voucher.member_expired`) at its own `expires_at`, a voucher (`ACTIVE`/`PAUSED`/`DEPLETED → EXPIRED`, `voucher.expired`) when its claim window closes; by `VoucherExpiryWorker` every 60 s and by the read that meets it first, so no read shows an expired voucher as usable. An `EXPIRED` voucher refuses a status change | api/src/infra/db/repositories/voucher-expiry.ts; api/src/domain/rewards/voucher-expiry.worker.ts |
| Console reward catalog: Owner/Business Developer list and detail, Owner-only create (DRAFT by default, `pointsCost` required), edit, pause and activate, from the Google session, checked in the write's transaction (OCT-236) | api/src/api/rest/console-rewards.controller.ts; api/src/domain/rewards/console-rewards.service.ts |
| Points and voucher wire types | ts-sdks/packages/contracts |
| Merchant Node client (REST) for credits, vouchers, webhook management, structured errors and cancellation | ts-sdks/packages/node |
| Browser auth SDK for merchant websites: Firebase-style Google sign-in, enrollment, session restore, zkLogin transaction signing and finalize, over Core's proxy routes. Live Testnet signing is verified by hand (`ts-sdks/examples/README.md`) | ts-sdks/packages/browser; ts-sdks/examples/browser-auth |
| Test layer: Vitest unit specs per domain/infra/SDK + integration specs against real Postgres/Redis (testcontainers), coverage-gated in CI | api/tests; ts-sdks/packages/*/tests; vitest.config.ts |
| Sui Move: capabilities, program_control, policy_version, credit_account (earn/redeem, expiry-bucket FIFO) | contracts/sui/sources; tests under contracts/sui/tests |
| Move-generated TS bindings (`@mysten/codegen`) + chain client | ts-sdks/packages/chain |
| Earn lands on Sui: durable PG command → outbox → worker dispatch → on-chain confirmation | api/src/domain/credits/chain-submit.worker.ts, chain-submit.processor.ts; api/src/infra/clients/sui |
| CORS enabled (permissive) so a separately-hosted frontend can call the API | api/src/main.ts |
| Validated configuration: every env var the API and worker read is checked at boot (`ENV_SCHEMA`), all problems reported at once; `DATABASE_URL` and the worker's issuer signer (plus the program admin signer when provisioning is enabled) are required; HTTP feature secrets may stay unset and are logged (OCT-60) | api/src/config; api/src/main.ts; api/src/worker.ts |
| Deploy image: one `Dockerfile` for the API, the worker, the migrations and the MCP server (the command picks the process, configuration from the environment only, no `.env` in the image); `scripts/migrate.mjs` applies the migrations and, on a Postgres without Supabase's roles (RDS), creates them first; CI builds the image, migrates an empty Postgres twice and checks the API's `/health` (OCT-317). On a Postgres whose user may not grant `BYPASSRLS`, `service_role` is created without it; RDS's admin may, so staging's has it. Nothing in Core runs as `service_role` (OCT-319). Deployed to staging, below | Dockerfile; scripts/migrate.mjs; docker/postgres-init/01-supabase-compat.sql; .github/workflows/check.yml |
| Staging on AWS (`ap-southeast-2`): `api.octap.biz` and `mcp.octap.biz` behind one load balancer, `api`, `mcp`, `worker` and `org-worker` on ECS Fargate (each worker with only its own KMS key), RDS Postgres and ElastiCache Redis with no public address, secrets in Secrets Manager. A push to `main` (an approved `dev` → `main` release PR, fast-forwarded) builds the image, migrates and rolls out, through a GitHub OIDC role with no stored AWS keys; PRs touching `infra/` get a reviewer-approved `terraform plan`; `apply` stays manual. Start and stop through a narrow Lambda. Runbook: `docs/deployment.md` (OCT-316, OCT-317–OCT-322, OCT-307, OCT-355) | infra/; infra/deploy.sh; .github/workflows/check.yml, promote.yml, infra-plan.yml; docs/deployment.md |
| Observability: a server-generated correlation id per HTTP request (`request.correlationId`, `X-Request-Id` header, access log line); public deep `/health` (database, Redis, Sui RPC; 503 only when the database or Redis is down); platform-admin `/v1/platform/health` with probe errors and worker lag (unsettled command outbox age per command type, webhook backlog, indexer checkpoints behind the chain) (OCT-60) | api/src/observability; api/src/api/rest/health.controller.ts; api/src/infra/db/repositories/operational-health.repository.ts |
| OpenAPI document for every REST route (paths, params, auth per route read from the guards' metadata), Swagger UI at `/docs` behind `OPENAPI_ENABLED`, request/response/query schemas generated from each handler's TypeScript types, committed `docs/openapi.json` (3.1) checked in CI (OCT-285) | api/src/api/openapi; scripts/openapi*.mjs; docs/openapi.json |
| Developer request log: every call an API key makes (method, route template, path, status, latency, category, correlation id, a failed call's error body, user agent), recorded after the response and kept 30 days; the Owner and Business Developers read it from the console as a filterable list, one call by `X-Request-Id`, a live tail, a RED summary (rate, errors, p50/p95/p99 per category, endpoint and key), a time series and grouped errors (OCT-298) | api/src/domain/developer; api/src/api/rest/console-request-logs.controller.ts; api/src/infra/db/repositories/request-logs.repository.ts |
| Developer sandbox mode: SANDBOX API keys (`octap_test_…`, fixed at issue, a Business Developer may create a sandbox write key) earn and redeem against a separate sandbox ledger (`sandbox_credit_balances`, `sandbox_loyalty_transactions`) with live validation and response shapes plus `isSandbox: true`: earns confirm at once with a synthetic `sandbox_…` digest, a redemption finalizes with any signature, and nothing reaches `credit_ownerships`, the outbox, a durable command, Enoki or the chain. `ApiKeyGuard` refuses a sandbox key on every write route not marked `@SandboxSupported()` (403 `SANDBOX_NOT_SUPPORTED`) (OCT-297) | api/src/domain/sandbox; api/src/infra/auth/api-key.guard.ts; api/src/infra/db/repositories/sandbox.repository.ts |
| On-chain evidence (OCT-334, for OCT-328): the organization's points history (`GET /v1/credits/transactions`, console `…/transactions`; filter by type, status, member), every transaction's digest and `confirmedAt`, the member's `creditAccountId` on their balance, the program with its frozen on-chain policy compared with the rules applied (`…/program`, `policyStatus`), and a member's balance reconciled live against `credit_account::spendable` (`…/members/:id/reconciliation`: MATCH / PENDING / MISMATCH / UNAVAILABLE, cached 30 s). Read-only, for API keys and the console's Owner and Business Developers. Ledger records (OCT-328): every transaction and top-up carries `ledger` (PENDING / CONFIRMED / FAILED, digest, confirmation time), console `…/vouchers/:id/ledger` and `…/members/:id/vouchers/:ownershipId/ledger` show the chain writes behind a voucher's terms and a member's voucher, and the System Admin reads `…/platform/organizations/:id/program` | api/src/domain/credits/ledger-evidence.service.ts; api/src/domain/credits/ledger-record.ts; api/src/api/rest/console-ledger.controller.ts; ts-sdks/packages/chain/src/client.ts |
| Audit log (OCT-333): who did what, durably. One append-only `audit_log` row per change, in the change's own transaction, with the actor taken from the request context (API key, console user, or SYSTEM outside a request): every outbox event recorded in an authenticated request, plus API key, webhook endpoint (origin only) and delivery, member, voucher edit, staff, invitation, first-Owner and organization changes; a change that changes nothing writes no row. Ids only, no personal data, never trimmed; the tenant role may only read and insert, and triggers refuse UPDATE, DELETE and TRUNCATE. Paged read API with actor/action/target/date filters: the Owner reads all of it, a Business Developer only API key, webhook endpoint, delivery and sandbox entries (OCT-433). Change requests (proposed, approved, rejected) and the worker results of program requests are audited too, and a System Admin reads any organization's log, each read recorded in it (OCT-352) | api/src/domain/audit; api/src/infra/db/repositories/audit.repository.ts; api/src/observability/request-context.ts |
| System Admin reads (OCT-352): platform-wide program analytics (totals, daily trend, each organization's figures paged and sorted) and one organization's summary, any organization's audit log, and request logs across organizations (list, summary with the busiest organizations, time series, error groups, one call). Read-only, System Admin only, no revenue figures; reads of one organization stay under its tenant context, and reading one organization's audit log or request log is recorded in it | api/src/api/rest/platform-observability.controller.ts; api/src/domain/analytics; api/src/domain/audit/audit-log.service.ts; api/src/domain/developer/request-logs.service.ts |
| CSV exports: `GET /v1/console/organizations/:organizationId/exports/{transactions,members,vouchers,program-report,audit-log}.csv`, streamed in pages (keyset, no row repeated or skipped), UTF-8 with a BOM, RFC 4180, dates in the organization's time zone, formula-like text prefixed with '. Members and the audit log are an Owner's; the rest are Owners' and Business Developers'. A file over 100,000 rows is refused before anything is sent, with `error: EXPORT_TOO_LARGE`. Every export is in the audit log (`export.<dataset>`, filters and row count). `POST …/exports` gives a single-use link for 5 minutes (`/v1/exports/:token/:file`, Redis, the token hashed), made as the user who asked and checked again when used; MCP `export_csv` returns that link, never the file | api/src/domain/exports; api/src/api/rest/console-exports.controller.ts; ts-sdks/packages/mcp/src/export-tools.ts |
| Background CSV exports (OCT-402): a file over the streaming limit, up to 2,000,000 rows, runs as a job (`POST /v1/console/organizations/:organizationId/export-jobs`, the same body as a link). The worker (`ExportJobWorker`) streams the rows into a multipart upload to a private, SSE-KMS, TLS-only, unversioned bucket at `exports/<organizationId>/<jobId>.csv` (no names in the key), hashing as it goes. A failure aborts the upload, so no partial file is kept. `export_jobs` (RLS) holds the status, rows, size, SHA-256 and expiry; files are kept a day (the bucket's lifecycle rule; a sweep marks the job EXPIRED and fails jobs whose worker stopped). List and status (`GET …/export-jobs[/:jobId]`); a Business Developer sees no members or audit-log jobs. `GET …/export-jobs/:jobId/download` checks access again, records `export.downloaded`, and redirects to a storage URL for 60 seconds. `POST …/export-jobs/:jobId/link` gives a one-time Core link for 5 minutes (`/v1/export-jobs/:token`), for a browser and MCP `get_export`. MCP `export_csv` starts a job when the file is too large. Unset `EXPORTS_BUCKET` answers 503. Bucket, key and roles in `infra/staging/exports.tf`; MinIO for local development | api/src/domain/exports; api/src/api/rest/export-jobs.controller.ts; api/src/infra/clients/exports; infra/staging/exports.tf; ts-sdks/packages/mcp/src/export-tools.ts |
| Analytics for the assistant: `GET /v1/console/organizations/:organizationId/analytics/{vouchers,campaigns,members,members/:memberId,insights,top-members,member-segments}`, for Owners and Business Developers, counted as the summary counts. Per-voucher and per-campaign performance in a window; member segments by last CONFIRMED earn or redemption (active 30 days, lapsing to 90, dormant, never); who is on top and who never redeemed, went quiet or joined (OCT-376); one member's totals in the window and since they joined, and first/last activity, without paging (`loyalty_tx_org_member_created_idx`, migration 0050, keeps it to that member's rows); and insights: the window against the one before it, budget runway at the window's pace (null when the chain can't be read), vouchers expiring unused within 7 days, top vouchers and signals (`EARN_DOWN`/`EARN_UP` ±20%, `BUDGET_LOW` ≤14 days, `REVERSALS_HIGH` ≥10%, `VOUCHERS_EXPIRING`, `MEMBERS_LAPSING`). MCP tools for each, plus `get_audit_log` and `list_mcp_tool_calls` for Owners | api/src/domain/analytics/program-insights.service.ts; api/src/infra/db/repositories/program-analytics.repository.ts; ts-sdks/packages/mcp/src/insight-tools.ts |
| Voucher plan preview (OCT-420): `POST /v1/console/organizations/:organizationId/analytics/voucher-plan` checks a voucher an assistant drafts without creating it, for Owners and Business Developers and read-only MCP tokens (`@McpReadAction`): the voucher rules `createVoucher` applies (first failing field), a taken code, the 24-hour activation window, an ended campaign, and the cost cap (`discountValue × totalSupply`, fixed amounts only) against an optional budget; warnings for no cap, an unprovisioned program, approval and too little history; the target group's size and who can already pay `pointsCost`; the redemption rate of the vouchers claimed in the last 90 days (from 10 claims; never above 1) and the uses and cost it suggests. MCP `preview_voucher_plan` | api/src/domain/analytics/voucher-plan.service.ts; ts-sdks/packages/mcp/src/insight-tools.ts |
| Audit evidence (OCT-77): each organization's finished periods (a UTC day by default) are sealed on Sui by the worker — the confirmed ledger facts and audit log rows of the period, hashed into a manifest and sealed in the immutable `octap_audit::evidence_seal` package, chained to the previous seal and contiguous on-chain (empty periods are sealed too, so none can be skipped). An encrypted (Seal) copy of each bundle goes to a Walrus Console private folder. Owner-only read API (periods, detail, bundle download, recomputation for the Console's Verify button) and `@octap/verify`, which checks a bundle or a recomputation against the seal read straight from Sui | api/src/domain/audit; contracts/audit; ts-sdks/packages/verify; api/src/infra/clients/walrus |
| Tenant authorization: API-key auth (`Authorization: Bearer`), scopes, credential issue/revoke | api/src/infra/auth |
| Console API keys: an Owner or Business Developer issues (`read` by default; only the Owner issues a live `write` key, while a Business Developer may issue a sandbox one, OCT-297), renames and revokes the organization's keys from the Google session (a Business Developer only read keys), at most 25 ACTIVE per organization (409 `API_CREDENTIAL_LIMIT_REACHED`); `/v1/api-credentials` and rotation are removed (OCT-70). The `admin` scope is retired: no route requires it, and a console key works for every integration flow (OCT-301) | api/src/api/rest/console-api-credentials.controller.ts; api/src/domain/identity/console-api-credentials.service.ts; api/src/infra/auth/api-credentials.service.ts |
| Credits: reversal of a CONFIRMED earn (while its points are unspent, not held by a pending redemption, and more than 10 minutes from expiry) or redeem, idempotent, at most once | api/src/domain/credits/reversal.service.ts |
| Credits: reversals of chain-confirmed earns/POS redemptions mirrored on-chain (`reverse_earn`/`reverse_redeem`, at most once on-chain too), via the same outbox → worker → digest-first path as earn | contracts/sui/sources/credit_account.move; api/src/domain/credits/chain-submit.processor.ts (`processReversal`); `recordReversalTransaction` |
| Webhooks: Owner-only console endpoint registration, disable/enable, secret rotation, a test event to one endpoint with the sender's message, tried once, one per endpoint every 10 seconds (`webhook.test`, OCT-297) and dead-letter replay (an API key only lists endpoints and deliveries, OCT-301), signed delivery, retry/dead-letter, Node SDK verifier and typed events (`constructWebhookEvent`) | api/src/domain/webhooks; ts-sdks/packages/node/src/webhooks.ts |
| Webhooks: one transactional outbox for every event (OCT-325): `recordEvent(tx, ...)` writes an `organization_events` row in the transaction of the change, endpoint or not, and queues one delivery per ACTIVE endpoint, all under one event id. Exactly one `credits.earn.confirmed` / `credits.redemption.confirmed` per chain-confirmed transaction, whichever path confirmed it; `credits.earned` at accept; voucher lifecycle events (`voucher.created` / `submitted` / `returned` / `activated` / `publish.failed` / `paused` / `archived`). Customer events (OCT-429): `member.created` on a first enrollment, `membership.level.changed` once per real level change (with its cause, direction and the refund that lowered it), `membership.settings.changed`, `credits.redemption.failed` (`REJECTED` or `NOT_SIGNED`) and `voucher.member_expiring` once per voucher 3 days before its deadline (`expiring_notice_at`, migration 0067). Events are kept 30 days, except those still owed or replayable (`EventRetentionWorker`) | api/src/infra/db/repositories/events.repository.ts; voucher-events.ts; api/src/domain/webhooks/README.md |
| Webhook delivery controls (OCT-429): per-endpoint event subscriptions (`event_types`, set on register or `PATCH`, Owner); body with `occurredAt`, `sequence`, `organizationId`, `apiVersion`; timestamped signature `x-octap-webhook-signature: t=…,v1=…` checked within 5 minutes by the SDK, signed with the old secret too for 24 h after a rotation (the old `x-octap-signature` is still sent); 9 attempts over about 3 days; every attempt kept (`webhook_delivery_attempts`, migration 0068) and listed in the console; an endpoint failing 72 h with no success turns off (`disabled_reason = FAILING`, a console notification, audited); bulk replay of an endpoint's dead letters since a time (Owner or Business Developer, 1000 per call); `GET /v1/events` (`listEvents`, `read` scope) to catch up by `sequence`, a minute behind the clock; MCP `replay_webhook_deliveries` and `set_webhook_endpoint_events` | api/src/domain/webhooks/README.md; api/src/domain/webhooks/webhook-events.service.ts; ts-sdks/packages/node/src/webhooks.ts |
| Console event stream (OCT-326): `GET /v1/console/organizations/:id/events`, Server-Sent Events of the organization's events as thin hints (type and subject ids) for the console to refetch; Owner or Business Developer with the Google ID token as Bearer (a `fetch`-based client), `Last-Event-ID` resume or `stream.reset`, heartbeat with an access re-check, closes when the token expires; one scan of `organization_events` per HTTP instance per second, not Redis pub/sub | api/src/domain/events; api/src/api/rest/console-events.controller.ts; ts-sdks/packages/contracts/src/organization-events.ts |
| Console sessions (OCT-432): signing in with Google starts a session that survives reloads and new tabs without Google. An `HttpOnly`, `SameSite=Lax` cookie (`octap_console_session`, path `/v1/console`) carries a random id; Redis keeps its hash, the user and the absolute end, and ends it after `CONSOLE_SESSION_IDLE_MINUTES` idle (120) or `CONSOLE_SESSION_MAX_HOURS` (168). `ConsoleAccessGuard` and `/me` use it when no bearer is sent, rebuilding the identity from the database each request. Cookie requests must send `X-OctaP-Console` (403 otherwise), and CORS answers credentials only to `CONSOLE_ORIGINS`. `POST /v1/console/auth/sign-out` ends it. Google ID tokens and MCP tokens still work as bearers | api/src/domain/identity/console-session.service.ts; api/src/api/rest/console-session.cookie.ts; api/src/api/rest/console-cors.ts; docs/console-google-login.md |
| In-app notifications (OCT-30): a feed of the organization events that need a person, with a severity (`NOTIFICATION_RULES` in `@octap/contracts`, exhaustive over every event type) and an audience (Owner, or Owner and Business Developers), grouped by a payload field per 15-minute bucket where a type asks (earn failures by failure code); one read mark per user and feed; open items read live from their records (pending voucher approvals, failed voucher publishes, a license in grace or expired, underpaid orders; for a System Admin: applications, change requests, transfers to settle), which leave only when resolved. Console routes under `/v1/console/organizations/:id/notifications`, platform routes under `/v1/platform/notifications` (polled, grouped by organization). A change request's decision is recorded as the internal event `organization.change_request.decided`: console and notifications only, never a webhook | api/src/domain/notifications; api/src/api/rest/notifications.controller.ts; api/src/infra/db/repositories/notifications.repository.ts; ts-sdks/packages/contracts/src/notifications.ts |
| Platform announcements (OCT-396): a System Admin posts a title, optional body and https link, and a severity (`INFO` or `WARNING`) to named active organizations or all of them (`POST /v1/platform/announcements`); every active member of each gets it as a `platform.announcement` notification (feed, bell, live stream), never as a webhook. One transaction writes the record, one event and one audit row per organization. `GET /v1/platform/announcements` lists what was sent, with target counts. No editing, deleting or scheduling | api/src/domain/notifications/announcements.service.ts, api/src/infra/db/repositories/announcements.repository.ts, api/src/api/rest/notifications.controller.ts, ts-sdks/packages/contracts/src/announcements.ts |
| One-time codes (OCT-423): a 6-digit code by SMS or email for a purpose, valid 5 minutes, used once, locked after 5 wrong tries, replaced by a newer one; only an HMAC is stored. One code per destination every 60 s and 5 an hour, 20 per IP and 10 per requester an hour (Redis; no code when Redis can't count). Delivery is `OTP_DELIVERY=mock` only: each message is kept as a test message that System Admins read, send and check at `/v1/platform/test-messages` (refused on mainnet). Codes and test messages are deleted after a day. No real SMS or email provider yet, and customer phone verification (OCT-280) is the first flow to use them | api/src/domain/otp, api/src/infra/db/repositories/one-time-codes.repository.ts, api/src/api/rest/platform-test-messages.controller.ts, ts-sdks/packages/contracts/src/one-time-codes.ts |
| Customer phone number (OCT-280): a new customer (no number, no membership anywhere) verifies a Vietnamese mobile number with an SMS code on Core's sign-in page, agreeing to share it, before sign-in finishes and they join the business; existing customers aren't asked. One number per customer. A signed-in customer adds or changes theirs with `sendPhoneCode`/`confirmPhone` in `@octap/browser-sdk`; the old number is freed. Google's email, name and picture are kept on the customer at sign-in. Members carry `phoneNumber` (full) and `phoneVerifiedAt`, in the console API and the members CSV | api/src/domain/identity/identity.service.ts, api/src/domain/identity/customer-phone.service.ts, api/src/api/rest/customer-sign-in.page.ts, ts-sdks/packages/browser/src/auth.ts |
| Authorization hardening: per-credential and per-IP public-route rate limiting, RLS enforced on every tenant-scoped read and write of the credits, rewards, webhooks and API-key repositories, including worker and indexer callbacks (OCT-289) | api/src/infra/auth; api/src/infra/cache; api/src/infra/db/rls.ts; api/src/infra/db/repositories/tenant-lookup.ts |
| System users: explicit SYSTEM_USER/SYSTEM_ADMIN platform roles, preserving legacy admin assignments through migration 0014 | api/src/infra/db/schema/auth.schema.ts; ts-sdks/packages/contracts/src/system-users.ts; docs/system-roles.md |
| Organizations: admin-attributed applications, paginated platform list/detail, safe slug resolution, one set of slug rules with a rate-limited availability check and suggestions from a business name, Owner slug renames applied at once (3 per 30 days) with the old slug redirecting for 90 days (OCT-367), durable worker-backed program provisioning/status | api/src/domain/organizations; api/src/api/rest/organizations.controller.ts |
| Administration: audited requests, ownership transfer, display-name approval, suspension/reinstatement/deactivation, terminal decisions and inactive-organization API-key enforcement | api/src/domain/administration; api/src/api/rest/administration.controller.ts |
| Organization details: Owners change display details (`name`, an https `logoUrl`) directly; legal details (legal name, tax ID, representative, CCCD, one-time type) change only through a System Admin-approved `UPDATE_IDENTITY` request, one pending per organization, stale approvals refused, the new CCCD held encrypted outside the request payload (OCT-281) | api/src/infra/db/organization-identity.rules.ts; api/src/infra/db/repositories/governance.repository.ts; docs/console-google-login.md |
| MCP sign-in: Core is the OAuth 2.1 authorization server for MCP hosts (dynamic client registration, authorization code with PKCE S256 behind the console Google sign-in, one-hour opaque tokens bound to user, organization and persona, revocation). `ConsoleAccessGuard` accepts these tokens on the bound organization only, rechecking the membership each time, for GET requests, and for writes only on routes marked `@McpWritable(target)` with the user-granted `mcp:write` scope and a single-use confirmation of that exact request (OCT-314); `octap-mcp serve-http` serves remote MCP over Streamable HTTP with the user's token (OCT-293). Each session sees the tools and prompts of its persona: Developers get member lookups and API keys, Owners get everything plus member vouchers and the refund policy, both get `get_connection` (OCT-294), and both get the organization's transactions, program analytics and API request logs (OCT-314). With `mcp:write`, write tools for vouchers and batches, members, API key rename and revoke, the refund policy, settings, the organization's display and webhooks (never anything that returns a secret or changes access): each prepares a change for the user to confirm, and `confirm_change` makes it once (OCT-314). A user lists the MCP hosts signed in as them (`GET /v1/console/mcp/connections`) and signs one or all out, from the Google console sign-in only; tokens are indexed per user in Redis (OCT-305; the page is OCT-344) | api/src/domain/mcp-auth; api/src/api/rest/mcp-oauth.controller.ts; ts-sdks/packages/mcp/src/http.ts; ts-sdks/packages/mcp/src/personas.ts |
| Dashboard assistant: `POST /v1/console/organizations/:organizationId/assistant/messages` streams (SSE) an answer from an OpenAI model (`OPENAI_MODEL`), which reads the organization through the MCP server with a 10-minute MCP token Core issues for the user's persona, revoked after the turn. 503 until the OpenAI key and model, `OCTAP_MCP_PUBLIC_URL` and MCP sign-in are set; limits on message and conversation length, 12 tool calls per turn, 10 messages per user per minute; no conversation stored, and what tools returned kept in Redis for 15 minutes per user, sign-in and chat for follow-ups (OCT-308, OCT-382) | api/src/domain/assistant; api/src/infra/clients/openai; api/src/api/rest/console-assistant.controller.ts |
| Assistant changes, confirmed by the user (OCT-422): the assistant's token has `mcp:write` so write tools prepare changes; `confirm_change` is not offered to it and the guard refuses its confirmations; the stream sends a `confirmation` event (Core's stored change); Confirm is the user's own console request with `X-Assistant-Confirmation` (used once, bound to user, organization and assistant; persona checked by the route; audited as the user); `GET`/`DELETE .../assistant/confirmations/:id` to show and cancel | api/src/api/rest/console-access.guard.ts; api/src/api/rest/console-assistant.controller.ts; api/src/domain/assistant/assistant.service.ts |
| MCP tool call trail: one `mcp_tool_calls` row per MCP tool call, reads and refusals included: user, organization, persona, MCP client, tool, outcome (SUCCESS, DENIED for 401/403, ERROR otherwise), Core status, request id. The MCP server names the call on every Core request (`X-OctaP-MCP-Tool`, `X-OctaP-MCP-Call`); Core refuses an MCP-token request without them (except the token check), records it before answering, and fails the read if the record fails. A call of several requests is one row; a later failure replaces a success once, then a trigger refuses any change. No arguments, query text or results. Kept a year (`McpToolCallRetentionWorker`); the tenant role cannot delete. Owner-only paged read `GET /v1/console/organizations/:organizationId/mcp-tool-calls`. A confirmed write also fills the row's write fields: the target type (the audit log's) and id, from the route or the created target, the confirmation id, and the body's idempotency key if the route takes one; each is set once. No console page yet (OCT-296) | api/src/domain/mcp-auth/mcp-tool-calls.service.ts; api/src/api/rest/mcp-tool-call.interceptor.ts; api/src/infra/db/schema/mcp-tool-calls.schema.ts; ts-sdks/packages/mcp/src/tool-kit.ts |
| MCP integration guide (OCT-433): `search_docs` and `read_doc`, and each docs page as an MCP resource (`octap://docs/<path>`, `octap://docs/vi/<path>`), from the Markdown docs.octap.biz is built from (`ts-sdks/docs`), packed into `dist/docs-content` at build, so the site and the assistant never disagree; offered to every persona and over stdio, and nothing reaches Core. The `integrate_sdk` prompt (Owner and Business Developer) checks the API key, the first request, the program and budget, the webhook endpoint and a delivery, and says what is missing, who fixes it (an Owner for what only an Owner can do) and which page to follow. A Business Developer reads the audit log's integration entries (API keys, webhook endpoints and deliveries, sandbox resets) through the same route and `get_audit_log`. The sandbox from the console and MCP: `POST …/sandbox/members/:memberId/earn` and `…/redeem` (reserved and settled at once) run the sandbox ledger under one of the organization's sandbox write keys, `DELETE …/sandbox` starts it over (audited `sandbox.reset`), for the Owner and a Business Developer; the MCP tools `sandbox_earn`, `sandbox_redeem` and `reset_sandbox` reach them once the user confirms. A sandbox key is still created only in the console: its secret never goes through MCP. The request-log reads take `environment` (LIVE or SANDBOX) | ts-sdks/packages/mcp/src/docs.ts; api/src/domain/sandbox/console-sandbox.service.ts; api/src/api/rest/console-sandbox.controller.ts; ts-sdks/packages/mcp/scripts/copy-docs.mjs; ts-sdks/packages/mcp/src/server.ts; api/src/domain/audit/audit-log.service.ts |
| Members: tenant customer search/detail, exact POS ID lookup, Owner-only profile/status edits and blocked-member command eligibility | api/src/domain/members; api/src/api/rest/members.controller.ts |
| Console: audited operator bootstrap/link script, direct Google identity verification, org/persona-protected profile/staff/credential reads, approved organization onboarding, Developer invitations and suspension/restoration, and System Admin first-Owner bootstrap for active ownerless organizations | api/src/domain/identity; api/src/api/rest/console*; docs/console-google-login.md |
| Identity: Google zkLogin via Enoki (address resolution, end-user binding, token-proven org enrollment, merchant `verifyCustomer` in the Node SDK), sponsored-transaction boundary for the future customer-signed redeem | api/src/domain/identity; api/src/infra/clients/enoki; api/src/infra/clients/sui/sui-transaction-builder.client.ts |
| Operations: durable-command acceptance with payload-hash conflict detection, reusable across features; UNKNOWN-state recovery for operations a crashed worker left stuck in PROCESSING | api/src/infra/db/repositories/operations.repository.ts (`acceptCommand`, `recoverStaleProcessing`) |
| Credits: real on-chain customer-signed POS redemption (reserve/finalize, sponsored, confirmed by reading the chain's own verdict) | api/src/domain/credits/pos-redemption.service.ts; api/src/api/rest/credits.controller.ts (`POST /v1/credits/redeem/reserve`, `POST /v1/credits/redeem/finalize`) |
| Credits: chain-time expiry buckets mirrored into Postgres (FIFO consumption, lazy expiry sweep, `CreditExpired` projection) | api/src/infra/db/repositories/credits.repository.ts (`expireDueBuckets`); api/src/domain/indexer |
| Indexer: `octap::credit_account` event projection with a committed cursor, reconciling PENDING/UNKNOWN earn and POS redeem from the chain; balance `asOfCheckpoint`/`observedAt`/`stale` | api/src/domain/indexer; api/src/infra/db/repositories/indexer.repository.ts |
| Operations: outcome-unknown chain submits (earn, POS finalize) resolved by a digest recorded before sending — confirmed, failed, or released once expired, never resent | api/src/domain/credits/chain-outcome.reconciler.ts; `OctapChainClient.sign`/`executeSigned`/`findTransaction` |
| Programs: per-organization on-chain program provisioning (create program, publish+activate policy, mint IssuerCap), worker-only. The Owner proposes the terms (`PROVISION_PROGRAM`: earn rate, point expiry, initial budget) and a System Admin approves; Core sets the shard count (`PROGRAM_SHARD_COUNT`). `program.provisioned`/`program.provision.failed` tell the Owner how it ended | api/src/domain/programs; api/src/domain/organizations/provisioning.processor.ts; api/src/infra/clients/sui/program-admin.client.ts |
| Programs: issuance budget. Owners top up within a budget cap a System Admin approved, with no further review, propose raising the cap (`PROGRAM_CAP_CHANGE`) for a System Admin to decide, and lower it themselves after typing the organization's slug (OCT-407; System Admins never propose program terms), a worker executes them with `AdminCap`, sessions and API keys read the live remaining amount, an earn it cannot cover gets 422, and `budget.low` warns at 80% and 95% used | api/src/domain/credits/issuance-budget.service.ts; api/src/domain/organizations/budget-top-up.processor.ts; contracts/sui/sources/budget_shard.move |
| Programs: earn-rate change. Owners change the base `earnBps` (`UPDATE_EARN_RATE`) after typing the organization's slug, with no review (OCT-407); a worker publishes and activates a new policy version with `AdminCap` (no new `IssuerCap`) and updates the program row in place (OCT-341). `budget.topped_up`/`budget.top_up.failed` and `program.earn_rate.changed`/`program.earn_rate.failed` tell the Owner how each ended | api/src/domain/organizations/earn-rate-change.processor.ts; api/src/domain/programs/programs.service.ts (`rotateEarnRate`); contracts/sui/sources/program_control.move (`activate_policy`) |
| Campaigns: time-boxed earn multiplier selected per earn (`campaignId`, 1x–10x, enforced on-chain by `credit_account::earn`'s `multiplier_bps`, with the campaign's id on `CreditEarned`, and still capped by the issuance budget), and voucher grouping (`vouchers.campaign_id`, stamped on single or batch create, with the batch bulk actions over a campaign's vouchers). Business Developers draft, the Owner activates (approves), pauses, resumes, ends and archives; earns naming a campaign that cannot boost them get 422 (OCT-340) | api/src/domain/rewards/campaigns.service.ts; api/src/domain/credits/campaign-boost.ts; api/src/infra/db/repositories/campaigns.repository.ts; contracts/sui/sources/credit_account.move |
| Membership levels (OCT-408): each organization's own levels, off by default, run by OctaP (points earned, money spent, purchases, or by hand) or sent by the business's server; automatic moves from confirmed earns, an optional yearly move down, a preview, levels set by hand (with a reason), and a history of every change. A refund lowers the level at once; a yearly check lowers at most one level. A license feature (`membership.levels`: Trial, Growth, Enterprise). A customer reads only their own. Extra points by level (OCT-411): each level's multiplier boosts its customers' earns, added to a campaign's and capped at 10x, applied on chain by `credit_account::earn`; a level's extra points don't count toward points earned | api/src/domain/membership; api/src/infra/db/repositories/membership.repository.ts; api/src/api/rest/membership.controller.ts |
| Voucher refunds: tenant-specific immutable policy versions and claim-time snapshots, Owner-only console publication recording the publishing user (`createdByUserId`; legacy key versions keep `createdByCredentialId`), history readable with a `read` key, atomic coupon/stock/refund decisions; the policy is the only gate on used/expired refunds by a `write` key (OCT-301) | api/src/domain/rewards/console-refund-policy.service.ts; api/src/domain/rewards/refund-policy.ts; api/src/domain/rewards/refund-policy.service.ts; api/src/infra/db/repositories/voucher-refund-policies.repository.ts; Node SDK |
| Licenses (OCT-329, part 1): a plan catalogue (`license_plans`: tier, monthly price in VND, terms sold, entitlements = features + limits) managed by the System Admin, never deleted; each organization's `licenses` copy a plan's entitlements when granted, so editing a plan never changes a license; state ACTIVE / GRACE (7 days) / EXPIRED worked out from the dates; active and suspended organizations got Growth for 12 months (migration 0046), a newly approved organization gets the trial in the approval's transaction (approval refused without an active trial plan, and the last one can't be turned off); Owners and Business Developers, `read` API keys and the System Admin read the license and its usage (confirmed transactions this license month, members, API keys, team) | api/src/domain/licensing; api/src/api/rest/licenses.controller.ts; api/src/infra/db/schema/licensing.schema.ts |
| License enforcement (OCT-329, part 2): 402 `LICENSE_LIMIT_REACHED` / `LICENSE_FEATURE_NOT_INCLUDED`; a `license_usage` counter per license month taken by earn, POS reserve and paid claims (hard stop at 110%, given back on failure), `license.usage_threshold` at 80% and 100% once per month; members (enrolling or reactivating), API keys and team capped at 100% under a lock; `@RequiresFeature` on webhooks, voucher batches, the assistant, MCP, sandbox keys and turning on voucher approval; no license, no limits | api/src/infra/db/repositories/license-enforcement.ts; api/src/api/rest/license-feature.guard.ts |
| License expiry and renewal (OCT-329, part 3): past the 7-day grace, new transactions answer 402 `LICENSE_EXPIRED` and nothing else stops; `LicenseExpiryWorker` sends `license.expiry_notice` at 30/7/1 days left, GRACE and EXPIRED, once per step (`licenses.expiry_notice_stage`, migration 0046), only for the latest license; renewal adds a license from the current `endsAt` (or now once expired); an upgrade to a higher tier starts now, with the days left of the replaced licenses added as days of the new plan; `POST /v1/platform/organizations/:organizationId/license` for the System Admin, audited | api/src/infra/db/repositories/licenses.repository.ts; api/src/domain/licensing/license-expiry.worker.ts |
| License orders (OCT-330, part 1): the Owner places an order for a plan and term (`license_orders`, RLS, migration 0047); the amount is the plan's monthly price × term, never from the request, and the plan's price and entitlements are copied onto the order; payment code `OCTAP` + 8 digits, unique; one order waits to be paid at a time; 24 hours to pay, then EXPIRED (worked out, not stored); each order has its VietQR image (`SEPAY_BANK_ACCOUNT`, `SEPAY_BANK_CODE`, 503 until set) | api/src/infra/db/repositories/license-orders.repository.ts; api/src/domain/licensing/license-order.service.ts |
| License payments (OCT-330, part 2): `POST /v1/billing/sepay/webhook` checks SePay's HMAC over the raw body (5-minute window), records each transfer once by SePay id in `payment_transfers` (migration 0048) and answers `{"success": true}`; `PaymentTransferWorker` matches it to the order: enough money marks it PAID and grants or extends the license once (`license.activated` / `license.renewed` / `license.upgraded`), otherwise UNMATCHED with a reason (`license.payment_needs_attention` when the organization is known); short transfers for the same order add up (earlier `UNDERPAID` ones become MATCHED when together they cover it); the license is granted from the plan as the order froze it (`monthly_price_vnd`, `entitlements` on `license_orders`, migration 0049) | api/src/infra/db/repositories/payment-transfers.repository.ts; api/src/domain/licensing/sepay-webhook.service.ts |
| License reconciliation and resolution (OCT-330, part 3): `SepayReconcileWorker` reads SePay's API v2 once a day (`SEPAY_API_TOKEN`; the last 72 hours bar 30 minutes, money in with `OCTAP`, every page, spaced under the rate limit, 429 waited out) and records transfers Core lacks, matched later by the same worker; a transfer from both the webhook and the API is told apart by the bank's reference (a partial unique index, so two recording it at once leave one row); the System Admin lists transfers and pays an order with an unmatched one, records a refund made outside, or sets one aside, each with a reason in `payment_transfer_actions` and `audit_log` (migration 0049) | api/src/domain/licensing/sepay-reconcile.worker.ts; api/src/infra/clients/sepay; api/src/api/rest/platform-payment-transfers.controller.ts |

### Known gaps in implemented features

- On-chain vouchers (OCT-279) are an alpha. Core still holds the issuer key for merchants, so a merchant's terms are published on its behalf; moving `AdminCap` to merchant owners and revoking caps are not started. A customer paying their own gas can call `claim_voucher` directly, which bypasses catalog stock and pausing, and which the indexer does not project; `credit_account::redeem` has the same gap. A customer's own-gas `use_voucher` landing after a refund leaves the voucher cancelled here and used on-chain, which only a log reports. The refund policy is published as part of the terms, and Core enforces it, not Move. The serial-only redeem route is gone, so the POC's redeem path needs OCT-228. Live Testnet verification through a real Enoki sponsorship is outstanding.
- Voucher refund policy settings have Owner-only console routes (OCT-301) but no frontend editor, approval queue or console staff roles yet. Refund windows measure elapsed time from claim, not appointment time. A used voucher can be reissued as a new one (OCT-263, below); reopening a used voucher and expiry extensions remain unimplemented. Live Testnet verification of the configurable policy cases remains outstanding.

- The **indexer** only reconciles rows still PENDING. The chain-submit worker now marks a row
  FAILED only on a returned on-chain `failure`; an `earn()` call that throws (outcome unknown)
  stays PENDING with its operation UNKNOWN, so the indexer confirms it if it landed. If it never
  landed, `ChainOutcomeReconciler` (OCT-52) releases it once the chain is past the transaction's
  expiration epoch — for address-balance gas that is the SDK's `ValidDuring` window, so up to two
  epochs (~2 days on testnet) of a held, `stale` balance first. `stale` is "anything
  pending", not "indexer behind the chain tip". First run starts at the stream head, not genesis
  (see `api/src/domain/indexer/README.md`).

- **Earn** is chain-dispatched (worker, IssuerCap-signed) and **POS redemption** is now also
  chain-dispatched (customer-signed, Enoki-sponsored, see the row above). Paid voucher claims now reserve stock and points atomically, require a customer signature through the same sponsored redeem/finalize pipeline, and activate only after chain confirmation (OCT-231). Since OCT-279, the claim also records the voucher on-chain in the same transaction, and only the customer's signature can mark it used. The catalog and serials remain in PostgreSQL.

- POS redemption's reserve/finalize split has no equivalent of Harbor's `/resume` endpoint for a
  package-version cutover mid-reserve (not applicable yet — this repo has no published-package
  migration story at all) and no admin/grant revocation race handling (POS redemption grants
  nothing to revoke). Its Redis reserve cache TTL (600s) is a judgment call, not read from Enoki's
  own sponsor-digest lifetime (undocumented at integration time) — may need tuning once exercised
  against real Enoki responses, not just the mocked tests and the local-Postgres repository
  checks this shipped with.
- `PosRedemptionService.finalize()`'s Redis cache deletion happens after
  `confirmPosRedemptionOnChain` commits, not in the same transaction (harmless: the entry expires
  on its own). Its webhook is no longer emitted there: `credits.redemption.confirmed` is queued
  inside the confirm itself (OCT-209).
- Customer sign-in (`GET /v1/identity/sign-in`, `POST /v1/identity/sign-in/complete`) and POS `redeem/finalize` are intentionally public (`@Public()`, no `@Tenant()`/`@Scopes()`), limited per client IP
  (`PublicRateLimitGuard`; set `TRUSTED_PROXY_HOPS` behind a proxy). Since OCT-394 the customer signs in on Core's own page, so
  Google's id_token never reaches a merchant, and merchants get a customer token Core signed for their organization only:
  `POST /v1/identity/verify` refuses a token issued for another organization. A sign-in is delivered only to an origin in the
  organization's sign-in origins. Enroll takes no `externalMemberId`, because a value the caller chooses proves nothing; a merchant-side
  way to set it is not built. The customer token is not a session for Core's own reads: balance and voucher reads still require the
  merchant API-key guard. The ephemeral keypair for signing is entirely client-side (this process only ever sees its public half).
  The Console screen for sign-in origins is not built yet (octap-web); the routes are.
- Earn is dispatched against the calling organization's own provisioned program (OCT-73,
  `domain/programs`' `resolveProgramConfig`); there is no shared default program. An organization
  without an `ACTIVE`, sharded `programs` row gets HTTP 422 on earn and on POS redeem reserve
  (`credit_account::redeem` needs no program ids — the account records its own program). There
  is no dedicated `domain/organizations` provisioning surface; console applications and
  platform approval now create org rows. There is no standalone
  `domain/policies` versioning/preview API yet — policy publish/activate are steps inside
  `ProgramsService.provisionForOrganization`, not their own CRUD surface. Provisioning can't be
  exercised live without a real `SUI_PROGRAM_ADMIN_PRIVATE_KEY` (checked `.env`: absent) — proven
  instead by a new Move test, `credit_account_tests.move`'s
  `earn_rejects_issuer_cap_scoped_to_a_different_program`, plus unit tests with a mocked
  `ProgramAdminClient`.
- Worker signers are AWS KMS keys (OCT-245, `docs/kms-signer.md`): the issuer and program admin
  keys are two `ECC_NIST_EDWARDS25519` KMS keys, signed through Mysten's `@mysten/aws-kms-signer`
  with the AWS SDK's default credential chain, so no private key material sits in app memory, on
  disk, or in an env var. On testnet the existing raw keys were imported into KMS, so both
  addresses and every cap they hold stayed put; the dev team signs through one shared IAM user
  scoped to `kms:Sign` on the two keys, Harbor's service-account model. AWS was chosen over the GCP KMS that Harbor (`D:\CommandOSS\harbor`,
  `SuiKmsSignerService`) uses; its design carried over (scheme read from the key, public key
  cached, production refuses raw keys), its GCP client code didn't need to. The two keys stay
  separate, each with its own IAM role, so a hosted worker can't sign with the `AdminCap` key. A raw `SUI_*_PRIVATE_KEY` still works as a local fallback when no KMS key is
  set (contributors without AWS access), and is refused on mainnet. Still deferred: mainnet keys with a
  stricter key policy and the worker on AWS compute with no access keys at all; Harbor's
  single-omnibus-signer model with per-tenant authorization tracked in the DB; `IssuerCap`/
  `AdminCap` revocation (no `revoke`/`burn` in the Move contracts); spend-anomaly alerting on the
  shared signers. Live KMS latency is measured with `scripts/check-kms-signer.mjs` and recorded in
  `docs/kms-signer.md` (about 0.5 s per signature from Vietnam to `ap-southeast-2`).
- Re-provisioning an organization (OCT-244): a member's existing `CreditAccount` stays in the old
  program, so their next `earn` aborts with `EWrongProgram`. The chain-submit worker then reads
  the account's on-chain `program_id`, and only if it differs from the organization's current
  program does it open a new account in the current program, replace `sui_credit_account_id`
  with it and retry the earn once. If the account is already in the current program (the same abort code
  also covers an IssuerCap for the wrong program), nothing changes and the earn fails for a human
  to look at. What is still not handled: the credits in the old account stay there on-chain, in
  the old program. Postgres `confirmedBalance` still counts them, but a POS redeem only sees the
  new account's on-chain balance, and a reversal of an earn made in the old program targets the
  new account and aborts. Moving balances between programs needs its own design.
- Fixed (OCT-55): the worker used to open every `CreditAccount` under a placeholder address
  derived from the PG ownership row id, nobody's private key — written before Identity existed
  and never updated, which would have permanently blocked POS redemption (`beneficiary` is set
  once at `open_account` and `credit_account.move` has no entry point to change it). Now looks up
  `end_users.suiAddress` via `CreditsRepository.findBeneficiaryAddress`, always populated by earn
  time since `organization_end_users` can only exist after a prior Google login.
- `operation_key` anti-replay and the issuance budget are enforced on-chain by
  `operation_shard`/`budget_shard` (OCT-41), with shard ids taken from the organization's
  `programs` row. Every program runs `shard_count = 1` today; see `contracts/sui/README.md`'s
  known gaps.
- `acceptCommand`'s payload-hash conflict only guards against this process accepting two
  different payloads under one key — `EarnService` already short-circuits on a repeated
  idempotency key earlier (at the `loyaltyTransactions` level), so in practice this conflict
  path isn't reachable through today's one real caller; it exists for the next caller that
  doesn't have its own equivalent check. A conflict also isn't mapped to a clean HTTP 409 yet —
  it surfaces as an uncaught error, since no caller can trigger it through the HTTP layer today.
- `recoverStaleProcessing` flips a stuck operation to UNKNOWN at worker startup, and
  `ChainOutcomeReconciler` then settles it by its recorded digest (OCT-52) — it never resubmits.
  It relies on the digest being recorded *before* sending, so an UNKNOWN earn with no digest is
  treated as never sent and released: an UNKNOWN row left over from before OCT-52 (when nothing
  recorded a digest first) would be released the same way, so check for
  `status = 'UNKNOWN' and sui_tx_digest is null` before deploying onto an existing database.
  A POS finalize digest whose sponsored bytes carry no expiration can't be proven never-landed
  and is logged for a human; while it is unresolved, `/reserve` refuses to sponsor fresh bytes
  for that hold (409) so it can't turn into a second on-chain redeem. A reserve that is never
  finalized at all is released lazily (OCT-244): the member's next reserve or balance read marks
  any of their holds that are past `ABANDONED_POS_HOLD_GRACE_MS` (30 min) and still have no
  finalize digest FAILED, and returns those points to the available balance. Until that member
  reserves or reads their balance again, the stale hold still shows in `pendingRedemption`; unsigned voucher claims also have a worker sweep; submitted digests are never released by age alone.
- `claimNextPending` is one conditional `UPDATE` per candidate row (documented in its own doc
  comment), not a batched `SKIP LOCKED` claim — fine for today's single worker only.
- Webhook endpoint `secret` (and, for 24 h after a rotation, `previous_secret`) is stored as
  plaintext, not via a secrets manager/KMS: a known, deliberate gap.
- Webhooks (OCT-429): an event recorded while an endpoint is disabled, or of a type it doesn't take,
  is never queued for it; the receiver reads it from `GET /v1/events` instead. Turning an endpoint
  off for failing tells the console only: Core has no email. The `x-octap-signature` header (no
  timestamp) is still sent for SDK 0.6 receivers and should be dropped in a later release.
- The console event stream (OCT-326) only carries what `organization_events` records: vouchers,
  credits, the issuance budget, and since OCT-429 a member joining, membership levels and settings.
  Member profile edits, API keys and webhook endpoints record no events yet, so those screens don't
  update from it. Recording one there (`recordEvent` plus its subject in
  `api/src/domain/events/event-subjects.ts`) streams it with no other change; whether merchants also
  get them as webhooks is undecided. The 5-streams-per-user limit is per HTTP instance. An open
  stream misses an event whose transaction stays open more than 60 s between recording it and
  committing; a reconnect still replays it.
- Notifications (OCT-30) show the last 30 days of events: the outbox's retention. Open items are
  not limited, being read from their records. A feed page skips the events a filter leaves out (a
  platform severity filter, a license reminder before grace) and may hold fewer than `limit` items
  with a next page still to come. Operations stuck in `UNKNOWN` are not an open item yet: no
  platform screen settles them. Email delivery is not built.
- **Reversing a spent earn is not supported** (OCT-334). An EARN can be reversed only while its
  bucket is whole, not held by a pending redemption, and more than 10 minutes from expiry (the
  chain checks expiry again when the worker submits), the same rule as the chain's `reverse_earn`. Otherwise the call is
  a 409, and the merchant compensates outside the ledger. There is no clawback debt: Postgres used
  to let the balance go negative while the chain refused the reversal, which left the two ledgers
  apart for good. Follow-up if refunds after spending are needed: a clawback on-chain
  (`reverse_earn` takes what remains of the bucket and records the rest as a debt that later earns
  repay and that blocks redemption), mirrored in Postgres. Reversing a REDEEM adds the points back
  without a bucket, matching the chain's `non_expiring` balance. Paid voucher claims use the same on-chain reversal pipeline, keyed by `voucher-claim-<ownershipId>`. Historical Postgres-only claims still have no chain receipt.
- **Expiry** (OCT-49) is lazy: due buckets are swept whenever the balance is read or spent, not
  by a scheduled job. Every balance check (POS reserve, voucher claim) and `GET /balance` sweeps
  first; only the informational `newBalance` in earn/POS-finalize responses can show a
  pre-sweep figure until the next read. Uses the server clock, not the Sui `Clock` (the two agree to
  within seconds). The forfeit is capped at the current balance, so expiry never creates debt.
  Earns confirmed before migration `0008` have no bucket until the indexer replays their
  `CreditEarned`: set the `octap::credit_account` row's `cursor` to null once after migrating.
- No mTLS: deliberately not built at the app layer — there is no reverse proxy/Dockerfile in
  this repo yet to terminate TLS in front of it, and raw `https.Server` client-cert verification
  inside the Node process would be guessing at a deployment shape that doesn't exist. mTLS
  belongs at a proxy (nginx/Envoy/load balancer) forwarding a verified-identity header, when one
  gets introduced.
- No request signing: HMAC signing was removed in OCT-70 (no route used it, and its key was the
  stored `keyHash`, so it added no secret). This leaves machine-to-machine API-key traffic (a
  merchant backend calling Core directly) with no request signing or replay protection. MCP
  sign-in (OCT-293) does not cover it: its tokens are console-session-bound and GET-only, and
  `MCP_OAUTH_SIGNING_KEY` only signs dynamic client registrations. The planned fix goes in the
  `@octap/sdk` transport layer, not per route, so every SDK caller, including the stdio MCP
  client, signs requests without its own logic. Key management through the SDK or MCP, if it
  comes back, needs a new design: an Ed25519 keypair held by the client and a scope ceiling.
- Creating a voucher takes no `idempotencyKey`: a create whose response is lost gets a 409 on retry,
  and the caller finds it with `listVouchers`. A later fix belongs in rewards: an `idempotencyKey`,
  or the same `code` and content returning the existing voucher.  Voucher lifecycle webhooks
  (OCT-325) cover create, submit, return, activate, publish failure, pause and archive; running out of
  supply (`DEPLETED`) and expiry send none.
- Console API keys record no creator or revoker, and survive the member who issued them leaving:
  an Owner revokes them by hand. There is no rotation and no expiry from the console.
- System-user (dashboard login) sessions are a separate, not-yet-started auth path from the
  API-key model entirely.
- RLS (`withTenant()`/`withRls()`, real `authenticated`/`service_role` roles and grants — see
  `docker/postgres-init`) covers every tenant-scoped method of `CreditsRepository`,
  `RewardsRepository`, `WebhooksRepository` and `ApiCredentialsRepository` (OCT-289), with a policy
  on `credit_ownerships`, `voucher_ownerships` and `credit_buckets` that resolves the organization
  through the member. Eight methods stay on the plain pooled connection, by design, each marked
  `RLS exception` in the code: `ApiCredentialsRepository.findByKeyHash` (finds the organization),
  `WebhooksRepository.claimDueDeliveries`' scan (every organization's due deliveries; each claim
  then runs under its organization), `CreditsRepository.findMemberOrganizationId` (finds the
  organization), `findCreditOwnershipBySuiAccountId` (the indexer only has the chain account) and
  `hasAnyLoyaltyTransactions` (environment-wide), and `OrganizationEventsRepository`'s
  `latestSequence` and `scanSince` (the console stream's scan over the organizations with a stream
  open on the instance; each event then goes only to its own organization's streams) and
  `deleteExpired` (trims every organization's events). Request paths pass the authenticated
  organization, so RLS refuses another organization's row. Only worker and indexer callbacks,
  which start from an id, first read that row's organization (`tenantOf` in `tenant-lookup.ts`);
  the console and POS finalize steps share two of them (`confirmPosRedemptionOnChain`,
  `confirmVoucherUse` and their `fail…`), keyed by a digest cached at the authenticated reserve. Checks on `organizations` and `end_users`,
  which the tenant role cannot read, run as the connection's own role (`asOwnRole`).
  `recordEarnTransaction` still accepts its command before entering `withActiveMember`, as before.
  Other repositories (identity, members, programs, operations, organizations…) are not converted.

## Not started

Suggested location follows the existing pattern: `api/src/domain/<feature>` for services and
module, `api/src/api/rest/<feature>.controller.ts` for HTTP, `api/src/infra/...` for persistence
and vendor clients.

### API domains

| Feature | Suggested location | Notes |
| --- | --- | --- |
| Identity: system-user (dashboard login) sessions | domain/identity | Separate from the Google zkLogin flow implemented above; merchant/admin dashboard login, not the end-user customer identity |
| Authorization hardening: mTLS | api/src/infra/auth | Basic API-key/scope/tenant guard is implemented; see Known gaps above |
| Wildcard subdomain hosting | domain/organizations / Web hosting | The console uses /organizations/:slug from the user's memberships; Core's slug resolver exists behind ORG_SLUG_ENTRY_ENABLED; DNS/host routing remains deployment work |
| Members: enrollment, identity binding | domain/members | Schema exists in members.schema.ts |
| Policies: standalone versioning and preview API | domain/policies | Publish/activate exist today only as steps inside `domain/programs`' provisioning flow, not their own CRUD/preview surface |
| Analytics: derived analytics export | domain/analytics; infra/clients/clickhouse; api/db/clickhouse | Analytics-only store |


### Workers

Each worker lives next to its feature as `<job>.worker.ts` (consumer lifecycle) and
`<job>.processor.ts` (one job through domain services), registered only in `api/src/worker.module.ts`.
A queue adapter goes in `infra/queue` when the first worker needs one.

| Job | Feature |
| --- | --- |
| Transaction submission to Sui (earn only — see known gaps) | credits (implemented: chain-submit.worker.ts) |
| Projection from chain to PostgreSQL | operations |
| Webhook delivery | webhooks |
| Analytics export | analytics |
| SePay transfer reconciliation (OCT-330) | licensing |
| Notification email delivery (no email infrastructure yet; would be one more reader of the outbox and `NOTIFICATION_RULES`) | notifications |

### Cross-cutting API

| Feature | Suggested location |
| --- | --- |
| Request validation pipes, error filters, interceptors | api/src/common or api/src/api |
| Redis cache and realtime push | infra/cache; infra/realtime |
| gRPC transport (server and Node SDK) | api/src/api/grpc; ts-sdks/packages/node/src/transports |
| Protobuf contracts | ts-sdks/packages/contracts |

### Sui Move contracts (contracts/sui/sources)

Object map from the design: `capabilities`, `program_control`, `policy_version`, `credit_account`
`budget_shard`, `operation_shard` (**implemented**, see Implemented above and
`contracts/sui/README.md`), `operation_receipt`, `campaign_authorization` (not
started).
Add each remaining module with its tests under `contracts/sui/tests`.

### SDKs

| Feature | Package |
| --- | --- |
| Offline earn-intent buffering | browser |
| Webhook signature verification | node |
| Deadlines and retries | node |

Core's public slug resolver is behind ORG_SLUG_ENTRY_ENABLED (default false) and no client calls it yet; the business console finds an organization by its slug among the signed-in user's memberships. It does not configure wildcard DNS.
