# Organization management and provisioning (OCT-36)

System Admin Google-authenticated platform routes:

- GET `/v1/platform/organizations`: cursor pagination (`limit` 1–100, default 25),
  status and literal name/slug search (`q`). Returns safe organization/program state
  and the latest provisioning operation; no private CCCD, signer keys or capabilities.
- GET `/v1/platform/organizations/:id`: same safe detail and provisioning state.
- Both return `program`: the program's current terms (`status`, `earnBps`, `expiryDays`,
  `initialBudget`, `policyVersion`), or null before one is set up. The console's
  GET `/v1/console/organizations/:id` returns the same `program` to Owners and Business Developers.
- GET `/v1/platform/owner-candidates?q=...`: up to 25 existing Google-bound users,
  searched by name/email (2–160 characters). Returns ID/name/email only.
- POST `/v1/platform/organizations`: existing onboarding input plus `ownerUserId`.
  Creates a PENDING_APPROVAL application, attributed to the admin, with the chosen
  initial Owner recorded separately. Approval uses OCT-208/OCT-39's existing atomic
  workflow; it grants Owner to that user, not implicitly to the requesting admin.

Programs are not provisioned by a platform route. The Owner sends the terms in a
`PROVISION_PROGRAM` change request, typing the organization's slug as `confirmation`; it is
created `APPROVED` with no review and queues the durable worker command at once (see
`domain/administration/README.md`). A set-up sent before that still waits for a System Admin's
decision, which queues the same command. The merchant
chooses its commercial terms and OctaP executes them. The shard count is Core's
(`PROGRAM_SHARD_COUNT` on the worker, 1–16, default 1).

Self-service applications and Owner profile updates continue using existing console
routes. Organization status, display-name review, transfer and deactivation are governed
by OCT-208 requests; there is no second direct status-mutation path.

## Worker boundary and outcomes

The HTTP module never imports ProgramsService, signers, the processor or worker.
Run a configured worker with `ORG_PROVISION_WORKER_ENABLED=true`; the default is false
so a normal issuer-only worker does not claim program-admin jobs. Set
`ORG_PROVISION_POLL_INTERVAL_MS` (default 3000) and the existing program-admin signer,
Sui network/package and issuer-public-key settings. The worker role needs program-admin
signing authorization and access to resolve the issuer's public address; private keys
and AWS credentials stay off Web/HTTP. See docs/kms-signer.md for signer setup.
`WORKER_JOBS=org-setup` runs only these jobs (setup, budget top-ups, earn-rate changes) in a worker
of their own, the one deployment that holds the program-admin key (OCT-321).

State: PENDING -> PROCESSING -> SUBMITTED (program ACTIVE). Pre-chain prerequisite
failure becomes FAILED, and the Owner may request a new set-up. Once chain calls
are attempted, any failure becomes UNKNOWN, including lost persistence after success.
Stale PROCESSING jobs older than 30 minutes become UNKNOWN. UNKNOWN is never claimed
or automatically resubmitted, and blocks new set-up requests for that organization. Every
outcome, the stale sweep included, records `program.provisioned` or `program.provision.failed`
in the same transaction as the status.

The existing provisioning adapter performs multiple chain stages. A transport error
may leave partial on-chain effects even if its program reservation was released.
Inspect operation/program state and Sui transactions as an operator before repairing
the record; do not clear UNKNOWN and mint again blindly. There is no automatic
multi-stage chain reconciliation or force-retry endpoint in this delivery. Errors
shown by the platform are sanitized; provider errors cannot expose credentials.

Admin list/detail shows program and operation state; Web polls in-flight detail and
supports manual status refresh. Live Testnet provisioning requires funded configured
signers. Integration tests persist real program/operation rows but fake the chain boundary;
they do not claim a live Testnet run or change a shared database.

## Tenant resolution

Public GET `/v1/organizations/resolve/:slug` returns only active organization
ID/name/slug (with `redirectTo` for a slug renamed away from, see below). Pending/suspended/archived
tenants return 404. Resolving a slug grants no role, and protected Core routes still verify tenant
access. No Host/X-Forwarded-Host tenant trust or wildcard DNS provisioning is introduced.

The business console does not call it. Its pages live under `/organizations/:slug`, and it finds the
organization by matching the slug against the signed-in user's memberships (`GET /v1/console/me`), so
a slug never reveals an organization the user doesn't belong to. Signing in keeps the page that was
asked for. A slug the user has no membership under, an old one included, opens the organization list.

The resolver is off by default: `ORG_SLUG_ENTRY_ENABLED` must explicitly equal `true`, otherwise it
returns 404. It is there for a future host that serves an organization at its own address before
anyone signs in. No DNS configuration is performed.

## Slugs (OCT-367)

One set of rules (`slugProblem` in `@octap/contracts`, `organization-slugs.ts`) for the application,
the resolve route, the availability check and a rename. A slug is trimmed and lowercased first
(`My-Shop` is `my-shop`), then must be 3–48 characters of `a-z`, `0-9` and single hyphens, not
starting or ending with one, and not in `RESERVED_SLUGS` (every name Core or the web routes, or
might).

- `GET /v1/console/organization-slugs/check?slug=&name=`, for anyone signed in to the console: `{ slug,
  available, reason, suggestions }`, `reason` one of `TAKEN`, `RESERVED`, `INVALID`. With `name`, up to
  3 available slugs from it (`Cà Phê Sữa Đá` gives `ca-phe-sua-da`, then `-2`, `-3`, …). 30 checks a
  minute per user, so it can't list every organization.
- **Renames:** `PUT /v1/console/organizations/:organizationId/slug` `{ slug }`, Owner only, applied at
  once with no review (not open to MCP). Refused when unchanged (400), taken (409), or after 3 changes
  in 30 days (409, `SLUG_CHANGES_PER_WINDOW`), since each change keeps a slug taken for 90 days. The old
  slug goes into `organization_slug_history` for 90 days: it resolves with `redirectTo` (the current
  slug) and nobody else can take it. The organization may take one of its own old slugs back. The
  rename answers `{ slug, previousSlug, redirectUntil }` and writes an `organization.slug_changed`
  audit row (from, to, until when it redirects).
