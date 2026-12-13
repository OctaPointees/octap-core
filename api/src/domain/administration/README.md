# Organization governance (OCT-208)

System Admin-only platform endpoints list/filter/page `organization_change_requests`
and approve/reject with a required reason. Decisions atomically apply the requested
effect, store reviewer/time/reason, and reject terminal requests with 409.

Owners submit POST `/v1/console/organizations/:id/change-requests`; System Admins use
POST `/v1/platform/organizations/:id/change-requests`.

GET `/v1/console/organizations/:id/change-requests` lists that organization's own requests, newest
first, to its active Owner and Business Developers (read-only). Filters: `status`, `requestType`;
`limit` 1–100 (default 25) and `cursor` (the last page's `nextCursor`; one from another organization
is a 400). Each item has `requestReason` (the proposer's), `reviewReason` (the System Admin's, null
while PENDING), `reviewedAt`, and `command`: the worker command an approved program request queued
(`operationId`, `status` PENDING/PROCESSING/SUBMITTED/FAILED/UNKNOWN, `errorMessage`), else null.
The payload never holds a CCCD (`UPDATE_IDENTITY` keeps only its last four digits). GET `/v1/platform/change-requests`
supports status, organizationId, limit 1–100 and UUID cursor. POST `/:id/approve|reject`
under that path requires `{reason}`. CREATE_ORGANIZATION decisions delegate to the
existing onboarding transaction, including initial Owner assignment and rejected slug release.

Other proposal bodies are `{requestType,reason,payload}`.

The program terms (`PROVISION_PROGRAM`, `BUDGET_TOP_UP`, `UPDATE_EARN_RATE`, `PROGRAM_CAP_CHANGE`)
are the merchant's to choose: only the organization's Owner proposes them (console route), and the
platform route answers 403 for them. A System Admin only approves or rejects, with a reason; a
top-up within the approved budget cap needs no decision at all, and neither does an earn-rate change or
a cap decrease the Owner confirmed (OCT-407, below). A Business Developer never
proposes them either (Owner-only console proposals). The worker reports each approved change's
result to the Owner as an event (console stream and webhooks; see "Results" below).

- PROVISION_PROGRAM: `{earnBps, expiryMonths | expiryDays, totalBudget, budgetCap?}`, through the
  bands of `checkProgramTerms`: `expiryMonths` 6–36 or `null` (never); an older console's `expiryDays`
  counts as the nearest whole number of months and meets the same bands, so 30 days is refused. `totalBudget` a positive safe integer of points, `budgetCap` (optional) a
  safe integer of at least `totalBudget`, which it defaults to. Other fields, `shardCount` included, are rejected:
  Core sets the shard count (`PROGRAM_SHARD_COUNT` on the worker, default 1). The organization must
  be ACTIVE with no program row and no PENDING/PROCESSING/UNKNOWN provisioning command, and only one
  can wait for review at a time (409). Approval re-checks the program and command, then queues the
  `ORGANIZATION_PROGRAM_PROVISION` command (idempotency key `program-provision-<requestId>`) in the
  same transaction. Point expiry never changes after this.

- TRANSFER_OWNERSHIP: `{targetUserId}` must select an active, Google-bound Developer
  in that organization. Exactly one active Owner is required. Approval demotes the
  previous Owner to active Developer and promotes the target to Owner in one transaction.
  Changed ownership/target eligibility rejects stale approval; roles cannot be chosen in payloads.
- UPDATE_PROFILE: `{name}` is available only to System Admins. Owners rename directly
  through the existing profile endpoint.
- UPDATE_IDENTITY: any of `{legalName, taxId, representativeName, nationalId, organizationType}`,
  at least one. Owners and System Admins can propose it; it is the only way legal details change
  (OCT-281). `organizationType` only classifies an organization that has none. The result must
  satisfy the setup rules for its type (a company keeps a legal name and tax number and has no CCCD;
  a household keeps a representative). One pending request per organization (409). The payload
  records the current details as `expected`, and approval rejects with 409 if they moved. The CCCD
  is stored encrypted in `organization_change_request_secrets`, never in the payload (only its last
  four digits); approval copies the ciphertext into `organization_identity_details`, and either
  decision deletes the row. See `docs/console-google-login.md`.
- BUDGET_TOP_UP: `{amount}` is a positive whole number of points. Owner-only proposal, never
  reviewed: it needs an active program, and the program's initial budget plus every top-up that has
  not FAILED (queued, running and UNKNOWN ones count) plus `amount` must stay within
  `programs.budget_cap`. If it fits, the request is inserted `APPROVED` (no reviewer, reason
  "Applied without review: within the approved budget cap", audited as proposed then approved) and
  one durable command is queued in the same transaction, which the worker with
  `ORG_PROVISION_WORKER_ENABLED=true` executes. If not, it is a 409 naming how much still fits, and
  nothing is recorded: the Owner raises the cap first. So a top-up is never PENDING. With no reviewer
  to catch a duplicate, one runs at a time: while a top-up command is PENDING, PROCESSING or UNKNOWN,
  another is a 409, so a second click or a retry after a lost response never funds the program twice.
  An unknown chain outcome becomes UNKNOWN, is never retried, and waits for an operator. The budget
  only grows; a top-up raises how many points may be issued, no money moves.
- PROGRAM_CAP_CHANGE: `{budgetCap}` is a positive whole number of points, different from the current
  cap, and not below what the program is already funded with (the sum above); otherwise 400. Owner-only
  proposal; it needs an active program, and while one waits for review another is a 409. The payload
  records `expectedBudgetCap`. An increase waits for a System Admin: approval rejects with 409 when the
  cap moved since then, or when top-ups since the proposal funded the program past the new cap;
  otherwise it updates `programs.budget_cap` in the same transaction. A decrease needs the Owner's
  confirmation (below) and applies on submission through the same checks. No worker and no chain call.

Owner confirmation (OCT-407): an `UPDATE_EARN_RATE` and a cap decrease carry `confirmation`, the
organization's slug typed exactly, beside `payload`; without it they are a 400 and nothing is recorded.
The request is inserted `APPROVED` with the reason "Applied without review: confirmed by the Owner"
(no reviewer; the Owner is the actor of both audit rows, and no `organization.change_request.decided`
event is sent, as for a top-up). `confirmation` is accepted only on these two request types (400
otherwise) and is never stored. It guards against a slip, not a taken-over session, so a cap increase
and an ownership transfer still wait for a System Admin.

Every top-up and cap change runs under the organization row lock (`FOR UPDATE`) and re-checks the cap
against the operations as they are at that moment, so a top-up and a cap decrease can never both
pass on stale figures. An earn never changes the funded sum, so it takes no part.

- UPDATE_EARN_RATE: `{earnBps}` is a whole number of basis points from 0 to 10000, different from the
  current rate. Owner-only proposal (OCT-341), confirmed by the Owner (below) and approved on
  submission (OCT-407). It needs an active program. The payload records the program's
  `expectedPolicyVersion` and `previousEarnBps`. It is a 409, with nothing recorded, while another
  earn-rate change is still running or ended UNKNOWN, or while one proposed before OCT-407 still waits
  for a System Admin (who can still decide it). It queues one durable command; the worker
  publishes and activates a new policy version (never a new `IssuerCap`) and updates the program row.
  An unknown chain outcome becomes UNKNOWN and is never retried. See `domain/programs/README.md`.
- SUSPEND: `{}` changes ACTIVE to SUSPENDED.
- REINSTATE: `{}` is proposed by System Admin and changes SUSPENDED to ACTIVE.
- DEACTIVATE: `{}` permanently changes ACTIVE to ARCHIVED; reinstatement is not recovery
  from archive. These are explicit enum values, added by migration 0018 for the two new types.

## OctaP suspends an organization (OCT-439)

A System Admin can also suspend or reinstate in one step, without a separate proposal
(`OrganizationSuspensionsRepository`):

- GET `/v1/platform/organizations/:id/suspension-impact` first: what a suspension would stop. Active
  customers and those with a points transaction in the last 30 days; points they hold and their worth
  in ₫; live vouchers and vouchers customers hold unused; active campaigns; license orders waiting for
  payment and when the license ends; live API keys and webhook endpoints; and a suspension already
  scheduled.
- POST `/v1/platform/organizations/:id/suspend` `{reasonCode, reason, notice?, noticeDays?}`. `reasonCode`
  is one of `UNPAID_LICENSE`, `TERMS_VIOLATION`, `SUSPECTED_FRAUD`, `SECURITY_INCIDENT`,
  `LEGAL_REQUEST`, `OTHER`. `reason` (1–1000 characters) is OctaP's own record. `notice` (up to 1000)
  is what the organization's team reads; without one they read "Suspended by OctaP". `noticeDays`,
  0–30 and 7 when omitted, is how long before it takes effect. 0 suspends at once, and only
  `SUSPECTED_FRAUD`, `SECURITY_INCIDENT` and `LEGAL_REQUEST` may (400 otherwise). ACTIVE only (409
  otherwise). A new suspension replaces one still scheduled, which becomes CANCELLED.
- POST `/v1/platform/organizations/:id/suspension/cancel` `{reason}` cancels the one scheduled (409
  when there is none).
- POST `/v1/platform/organizations/:id/reinstate` `{reason}`. SUSPENDED only (409 otherwise). The team
  reads "Reinstated by OctaP".

Each suspension or reinstatement writes a SUSPEND or REINSTATE request already `APPROVED`, requested
and reviewed by the System Admin, with `proposed` and `approved` audit rows and an
`organization.change_request.decided` event, in one transaction. A scheduled SUSPEND keeps
`effectiveAt` in its payload, with `appliedAt` null until `OrganizationSuspensionWorker` (worker,
every `ORGANIZATION_SUSPENSION_POLL_INTERVAL_MS`, a minute) applies it: under the organization's lock,
once. If the organization is no longer active by then, the schedule is cancelled instead.

The business is told, and never why: the System Admin's `reason` goes only into the payload's
`internalReason`, and the `reasonCode` stays there too. The platform list returns them; the
organization's own list (`GET /v1/console/organizations/:id/change-requests`) leaves both out, and its
audit rows and events carry the notice.

- Webhooks and the console's notifications, for every member of the team:
  `organization.suspension_scheduled` (`effectiveAt`, `notice`, `contactEmail`),
  `organization.suspension_cancelled`, `organization.suspended` (`suspendedAt`, `notice`,
  `contactEmail`) and `organization.reinstated`.
- While scheduled, the organization works as usual, and `GET /v1/console/me` gives it a
  `scheduledSuspension` (`effectiveAt`, `notice`, `contactEmail`), for the console's banner.
- Once suspended, `GET /v1/console/me` and sign-in return it under `suspendedOrganizations`
  (`suspendedAt`, `notice`, `contactEmail`), apart from `organizations`, and its routes stay 403. Its
  API keys get 403 with `code: ORGANIZATION_SUSPENDED` and work again after reinstatement.
- `contactEmail` is `OCTAP_SUPPORT_EMAIL`, where the team writes if they think it is a mistake; null
  when it isn't set.

All proposals snapshot organization status and retain the submission reason in payload
when the decision replaces the request reason. An unexpected current status rejects approval.
Rejection changes only the request. There is no maker/checker restriction beyond System Admin
authorization: an admin may review their own platform proposal under this scoped policy. Program
terms cannot be a System Admin's own proposal, since only the Owner proposes them.

## Results

The organization worker settles each approved program command and records its event in one
transaction (`OrganizationsRepository.settle`), so status and event never disagree:

| Request           | Applied                     | Not applied (`outcome` FAILED or UNKNOWN, with `reason`) |
| ----------------- | --------------------------- | -------------------------------------------------------- |
| PROVISION_PROGRAM | `program.provisioned`       | `program.provision.failed`                               |
| UPDATE_EARN_RATE  | `program.earn_rate.changed` | `program.earn_rate.failed`                               |
| BUDGET_TOP_UP     | `budget.topped_up`          | `budget.top_up.failed`                                   |

FAILED means nothing reached the chain; the Owner may ask again. UNKNOWN means it may have: it is
never retried and blocks the same kind of change until an operator settles it (an UNKNOWN top-up
also keeps counting against the cap until then). A command a worker
abandoned (PROCESSING over 30 minutes) becomes UNKNOWN with its event too. Each carries the
`changeRequestId`. They reach the console stream (`program` / `issuanceBudget` subjects) and the
organization's active webhook endpoints.

Portal memberships are hidden/denied while the organization is inactive. The API-key guard
joins organization status on every lookup; existing valid credentials work again after
reinstatement, but revoked/expired keys and inactive memberships remain invalid. New earn/POS
acceptance additionally locks eligibility (OCT-71); vouchers already check it. Already accepted
chain work can settle/reconcile to avoid stranding holds or contradicting chain results.

Worker suspension is not cancellation of on-chain transactions. No live database or chain
state was modified by the tests; apply migrations as part of deployment before these routes.
