# Audit

Three audit layers: the audit log (OCT-333, below), ledger verification (OCT-328/334, in
`domain/credits`) and sealed evidence (OCT-77, [Evidence](#evidence)).

## Writing

- **Where.** `recordAudit(tx, …)` (`infra/db/repositories/audit.repository.ts`) writes one
  `audit_log` row on the caller's transaction, so a change and its row commit together or not at
  all.
- **Who.** The actor comes from the request context (`observability/request-context.ts`).
  `CorrelationIdMiddleware` opens a context per HTTP request. `ApiKeyGuard` sets a `CREDENTIAL`
  actor, and `ConsoleAccessGuard` sets a `USER`. With no request (a worker, the indexer, a
  script), the actor is `SYSTEM`. Services pass nothing down. Background work started from inside
  a request (the console stream's poll timer, an API key's `lastUsedAt` write) runs through
  `outsideRequestContext`, so it never acts as that request's caller.
- **Outbox events.** `recordEvent` audits every event recorded inside an authenticated request,
  as `action = <event type>` with the event id: `credits.earned`, `credits.reversed`,
  `voucher.*`. Events from workers and the chain (confirmations, `budget.low`) are not audited:
  nobody did them. The ledger already records them.
- **Explicit rows:**
  - `api_key.issued` / `renamed` / `revoked`
  - `webhook_endpoint.registered` (the URL's origin only: a path often carries a token) /
    `enabled` / `disabled` / `secret_rotated` / `tested` (the test ping, OCT-297)
  - `webhook_delivery.replayed`
  - `member.blocked` / `unblocked` (only from BLOCKED) / `updated`
  - `voucher.updated` (field names only; a status change is its own `voucher.*` event)
  - `voucher.reissued` (target: the new voucher; `changes`: the used voucher and the catalog entry,
    never the reason, OCT-263)
  - `credits.redemption.accepted` (target: the REDEEM transaction; `changes`: the points): an API
    key opened a POS redemption. Its confirmation comes from the member's signed finalize, which has
    no caller, so this row is what ties the redemption to the key and the call.
  - `credits.earn.accepted` (target: the EARN; `changes`: `pointsAmount: 0`): a purchase too small
    to earn a point. It records no event, so it gets its own row.
  - `voucher.claim.accepted` / `voucher.grant.accepted` / `voucher.use.accepted` (target: the copy):
    the call that asked for a claim, an API grant or a use; the copy's own events come later from
    the worker.
  - `voucher.given` (target: the voucher; `changes`: the new copy and the member, by id): the Owner
    gave a member a copy from the console. The reason stays on the copy (`give_reason`), never here.
  - `staff.suspended` / `restored`
  - `invitation.created` / `revoked` (also each pending invitation a suspension revokes) / `accepted`
  - `organization.profile_updated` / `settings_updated` / `owner_assigned` (a System Admin's
    first Owner)
  - `refund_policy.published` (target: the version number)

  - `change_request.proposed` / `approved` / `rejected` (target: the request; `changes` holds
    its type and the reason, never the payload): every request, from an organization application
    to a top-up, so the platform's decisions on an organization are in its own log (OCT-352)
  - the result of an approved program request, as SYSTEM, from the worker: `program.provisioned`,
    `program.provision.failed`, `program.earn_rate.changed`, `program.earn_rate.failed`,
    `budget.topped_up`, `budget.top_up.failed` (target: the request), the same event the Owner
    hears (`recordEvent(..., { audit: 'always' })`)
  - `platform.audit_log.read` / `platform.request_log.read` / `platform.license_history.read`: a
    System Admin read this log, one organization's request log or its license history (`changes`: the view and filters, never the data), so the
    organization sees that OctaP looked (OCT-352)
  - `platform.suspension_impact.read`: a System Admin read what suspending the organization would
    stop (customers, points, vouchers, orders, keys; OCT-439), before deciding
  - `platform.verification.read`: a System Admin opened the organization's identity check (every
    attempt, the card's name, the decisions), whatever its state
  - `platform.members.read`: a System Admin read the organization's members (`changes.view`: `list`
    with its filters, `detail` or `transactions` of one `memberId`, or `lookup` with the `memberIds`
    a search across OctaP found here, never what was searched), whatever its status

  A change that changes nothing (disabling a disabled endpoint, suspending a suspended member)
  writes no row. Decisions made before OCT-352 are only in `organization_change_requests`.

## Storage

- **Durable and append-only.** Nothing trims it. The tenant role is granted only `SELECT` and
  `INSERT` (`scripts/migrate.mjs` revokes the rest after its blanket grant). Triggers refuse
  `UPDATE`, `DELETE` and `TRUNCATE` for every role, the owner included. Only the integration
  tests' `resetDb` switches the TRUNCATE trigger off, inside its own transaction.
- **No personal data.** Rows hold ids, field names and non-personal values only. Names and
  emails stay in their source tables. The read API resolves an actor's label at read time.
- **Shape.** Actor / action / target, as in WorkOS, Pangea and OCSF API Activity. `sequence`
  orders the log, and a future signed export (OCT-77) can digest it in batches. It is shared by
  every organization, so it never leaves the server: the read API pages by row id.

## Reading

`GET /v1/console/organizations/:organizationId/audit-log`. Newest first, cursor-paged,
filterable by `from`/`to` (ISO 8601 with an offset or `Z`), `actorType`, `actorId`, `action`
(exact, or a prefix ending in `.`), `targetType` and `targetId`.

The Owner and a Business Developer read every entry, read-only (role gaps, Hiếu 2026-12-21; from
OCT-433 until then a Developer read only the integration's entries). A Developer cannot read staff
contact details, so an actor with no name is labelled "Team member" for them, not by email. The CSV export of the audit log stays the Owner's.

`GET /v1/platform/organizations/:organizationId/audit-log`: the same read for a System Admin, for
any organization in any status (OCT-352). Each call records `platform.audit_log.read` in that log,
in the same transaction and after the page is read, so a page never shows its own read.

## Platform audit log

`platform_audit_log` holds what a System Admin did to the platform itself, with no organization
behind it: `license_plan.created` (`changes.plan`: the plan's terms) and `license_plan.updated`
(`changes.fields`, `from`, `to`; a change that changes nothing writes no row). Same rules as
`audit_log`: written in the change's transaction (`recordPlatformAudit`), append-only by trigger,
ids only. It is a table of its own because every `audit_log` row belongs to one organization. No
tenant reaches it: row level security with no policy, and no grant to the tenant role.

`GET /v1/platform/audit-log`: System Admin only, newest first, with the organization log's filters
and paging; `actorId` reads what one admin did.

## Evidence

Sealed evidence (OCT-77). It answers an auditor's question: *is this period's data still what it
was when the period ended?* Sui already proves the on-chain ledger. What it cannot prove alone is
the off-chain record: who did what (the audit log above), receipts, purchase amounts, and which
receipt went with which chain transaction. Sealing makes any later change to them detectable.

- **Periods.** A UTC day (`EVIDENCE_PERIOD_MS`, five minutes for a demo). An organization's
  periods start at the period of its first activity and are contiguous from then on: a period with
  no activity is sealed too, as empty (archive status `SKIPPED`), so leaving a period out is not
  possible and data that later appears in an empty period is caught. An organization that never had
  activity has no periods. The worker
  (`evidence-seal.processor.ts`, on when `EVIDENCE_SEAL_ENABLED=true`) seals a period
  `EVIDENCE_SEAL_DELAY_MS` after it ends (10 minutes), which leaves room for writes still committing
  at the boundary. Nobody creates, edits or deletes a period by hand.
- **What a period holds.** Its `ledger`: loyalty transactions whose Sui transaction was confirmed
  in the period, with fields that never change once confirmed (no status: a reversal is its own fact,
  in its own period). Its `audit`: the audit log rows written in it. From format v2, its `vouchers`:
  one fact per voucher chain write on a member's copy (`GRANT`, `CLAIM`, `USE` per copy, `REFUND`).
  A reversal mirrored on the chain (OCT-50) is in the ledger once its mirror lands, under the chain
  transaction linked to it then. Never sandbox data (separate
  tables), the outbox (trimmed after 30 days) or the request log (kept 30 days).
  `EvidenceRepository.ledgerFacts`, `auditFacts` and `voucherFacts` are the one definition of them.
- **Confirmation time.** A fact is filed under the time OctaP first learned the chain executed it:
  `blockchain_transactions.confirmed_at` for a transaction with a chain transaction of its own, and
  `operations.confirmed_at` for a voucher grant or use command. The latter is set once, when the
  command becomes SUBMITTED, and never moved; `updated_at` is not used, as a retry or a touch moves
  it. A command settled by code that predates the column (a deploy rolling out) is stamped `now()`
  by the sealer before it seals, which is after every sealed period. An expiry has no chain transaction (the chain's clock applies it): it is
  not a sealed fact, and the points it takes were sealed when they were earned.
- **Formats.** A period keeps the format it was sealed in (`voucher_hash` null means v1), and a bundle
  or a check rebuilds it in that format, so periods sealed before v2 still verify. New periods are
  sealed as v2. Rows confirmed before `operations.confirmed_at` existed were backfilled from
  `updated_at`; that only feeds v2 periods and Trace, never a v1 period.
- **Manifest.** Each section is hashed (sha256 of one canonical JSON line per fact), and the
  manifest (format, organization, period, its sections, the previous period's manifest hash) is
  hashed again. `@octap/verify` (`ts-sdks/packages/verify`) does the hashing, so Core, the Console and an
  auditor compute the same value.
- **Seal.** `octap_audit::evidence_seal::seal` (`contracts/audit`), signed by the issuer key, which
  holds the package's `SealerCap`. A seal is frozen and stamped by the chain's clock. The package's
  registry refuses a seal that does not start exactly where the organization's latest one ended, so a
  sealed period can't be resealed, replaced, skipped or have another inserted before it. The package is immutable. A seal that
  may have landed on an interrupted try is looked up on-chain before it is sent again.
- **Copy on Walrus.** When `WALRUS_CONSOLE_API_KEY` and `WALRUS_CONSOLE_BUCKET_ID` are set, each sealed
  bundle is Seal-encrypted and uploaded to a Walrus Console private folder
  (`infra/clients/walrus`). Sealing never waits on it. Create the folder in Console first, then
  mint the `read_write` key and sign its access grant: a key is granted the private folders that
  exist when it is minted. The Console network (`WALRUS_CONSOLE_NETWORK`, mainnet by
  default) is independent of `SUI_NETWORK`: the copy is only stored there.
- **Reading** (Owner only, like the audit log), under
  `/v1/console/organizations/:organizationId/evidence`:
  - `GET /`: the periods, newest first, with `sealedThrough` and `periodCount`.
  - `GET /:periodId`: its hashes, its seal (network, package, object, transaction) and its copy.
  - `GET /:periodId/bundle`: the file for an auditor, the manifest as sealed plus the period's
    facts as the database holds them now. `npx @octap/verify <file>` checks it against Sui.
  - `GET /:periodId/verification`: for the Console's Verify button, the manifest as sealed and the
    period recomputed now. The browser checks both against the seal read straight from Sui
    (`verifyRecomputation`). Both hashes come from OctaP's server, so this is OctaP checking its own
    data: it catches a change made behind OctaP's back, not one OctaP makes itself. The check that
    needs no trust in OctaP is the bundle, or the files in the Owner's Drive, against Sui.
  - `GET /history`: every sealed period, for `npx @octap/verify history <file>`.
- **The Owner's own copy in Google Drive** (`evidence-drive.*`). The Owner connects their Drive
  (`GET`/`DELETE /drive`, `POST /drive/connect`, then Google comes back to the public
  `GET /v1/evidence-drive/callback`). Only the `drive.file` scope: OctaP sees only files it made and
  the folder the Owner picks. The refresh token is stored encrypted (`EVIDENCE_DRIVE_TOKEN_KEY`).
  The connection then waits in `CHOOSING_FOLDER`: the console opens Google's picker
  (`POST /drive/picker` gives it a short-lived token from the Owner's own grant) and the Owner picks
  a folder or a shared drive, or none for My Drive (`PUT /drive/folder`). OctaP makes the "OctaP
  records" folder there; changing it later, or choosing again after the folder was lost, saves every
  period again into the new one. Every Drive call reaches shared drives (`supportsAllDrives`). After
  each sealing run the worker saves every sealed period not saved yet into its own folder, under that
  "OctaP records" folder:
  `summary.json` (the manifest as sealed, in canonical JSON, so a plain SHA-256 of the file is the
  seal's `manifest_hash`), one `.jsonl` file per section (each one's SHA-256 is its section's hash),
  CSV files for Excel, `evidence.json` and a `README.txt` on checking it all without OctaP. Then
  it rewrites `history.json` in the root folder. Only data that still gives the sealed hash is
  saved. Saving stops (`BROKEN`, with a reason for the Owner) when Google refuses the grant, the root
  folder is deleted, or the Owner who connected it is no longer the Owner; connecting again starts a
  new folder and saves every period into it. Connecting, disconnecting and stopping are audited.
- **The daily check.** The worker rebuilds every sealed period about once a day and records whether
  it still matches its seal (`check_matches`, `checked_at`), so a change after sealing shows on the
  Audit page without anyone pressing Verify.

A Postgres reset that keeps an organization's id while the chain keeps its seals would leave that
organization unable to seal (its first new seal names no previous one). Testnet data is disposable:
republish `contracts/audit` after such a reset.
