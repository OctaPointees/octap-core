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

The program terms (`PROVISION_PROGRAM`, `BUDGET_TOP_UP`, `UPDATE_EARN_RATE`) are the merchant's to
choose: only the organization's Owner proposes them (console route), and the platform route answers
403 for them. A System Admin only approves or rejects, with a reason. A Business Developer never
proposes them either (Owner-only console proposals). The worker reports each approved change's
result to the Owner as an event (console stream and webhooks; see "Results" below).

- PROVISION_PROGRAM: `{earnBps, expiryDays, totalBudget}`: `earnBps` 0–10000, `expiryDays` 1–3650,
  `totalBudget` a positive safe integer of points. Other fields, `shardCount` included, are rejected:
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
- BUDGET_TOP_UP: `{amount}` is a positive whole number of points. Owner-only proposal. Only one can wait for review at a time (409); ask again
  after the decision. The budget only grows.
  Approval needs an active program and queues one durable command in the same transaction, which the
  worker with `ORG_PROVISION_WORKER_ENABLED=true` executes. An unknown chain outcome becomes UNKNOWN and is
  never retried. A top-up raises how many points may be issued; no money moves.
- UPDATE_EARN_RATE: `{earnBps}` is a whole number of basis points from 0 to 10000, different from the
  current rate. Owner-only proposal (OCT-341). It needs an active program, and only
  one can wait for review at a time (409). The payload records the program's `expectedPolicyVersion`
  and `previousEarnBps`. Approval rejects with 409 when the policy moved since then, or while another
  earn-rate change is still running or ended UNKNOWN. Approval queues one durable command; the worker
  publishes and activates a new policy version (never a new `IssuerCap`) and updates the program row.
  An unknown chain outcome becomes UNKNOWN and is never retried. See `domain/programs/README.md`.
- SUSPEND: `{}` changes ACTIVE to SUSPENDED.
- REINSTATE: `{}` is proposed by System Admin and changes SUSPENDED to ACTIVE.
- DEACTIVATE: `{}` permanently changes ACTIVE to ARCHIVED; reinstatement is not recovery
  from archive. These are explicit enum values, added by migration 0018 for the two new types.

All proposals snapshot organization status and retain the submission reason in payload
when the decision replaces the request reason. An unexpected current status rejects approval.
Rejection changes only the request. There is no maker/checker restriction beyond System Admin
authorization: an admin may review their own platform proposal under this scoped policy. Program
terms cannot be a System Admin's own proposal, since only the Owner proposes them.

## Results

The organization worker settles each approved program command and records its event in one
transaction (`OrganizationsRepository.settle`), so status and event never disagree:

| Request | Applied | Not applied (`outcome` FAILED or UNKNOWN, with `reason`) |
| --- | --- | --- |
| PROVISION_PROGRAM | `program.provisioned` | `program.provision.failed` |
| UPDATE_EARN_RATE | `program.earn_rate.changed` | `program.earn_rate.failed` |
| BUDGET_TOP_UP | `budget.topped_up` | `budget.top_up.failed` |

FAILED means nothing reached the chain; the Owner may ask again. UNKNOWN means it may have: it is
never retried and blocks the same kind of change until an operator settles it. A command a worker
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
