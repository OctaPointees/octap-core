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
The same decision (`settleApplication`) runs with no reviewer when the applicant passes eKYC, and
with the System Admin's eKYC review (`/v1/platform/verifications`); see the identity README.

Other proposal bodies are `{requestType,reason,payload}`.

The program terms (`PROVISION_PROGRAM`, `BUDGET_TOP_UP`, `UPDATE_EARN_RATE`, `PROGRAM_CAP_CHANGE`)
are the merchant's to choose: only the organization's Owner proposes them (console route), and the
platform route answers 403 for them. A System Admin only approves or rejects, with a reason; a
top-up within the budget cap needs no decision at all, nor does an earn-rate change the Owner
confirmed (OCT-407, below), nor a cap change, which the Owner makes alone after an email code. A Business Developer never
proposes them either (Owner-only console proposals). The worker reports each approved change's
result to the Owner as an event (console stream and webhooks; see "Results" below).

- PROVISION_PROGRAM: `{earnBps, expiryMonths | expiryDays, totalBudget, budgetCap?}`, through the
  bands of `checkProgramTerms`: `expiryMonths` 6–36 or `null` (never); an older console's `expiryDays`
  counts as the nearest whole number of months and meets the same bands, so 30 days is refused. `totalBudget` a positive safe integer of points, `budgetCap` (optional) a
  safe integer of at least `totalBudget`, which it defaults to. Other fields, `shardCount` included, are rejected:
  Core sets the shard count (`PROGRAM_SHARD_COUNT` on the worker, default 1). The organization must
  be ACTIVE with no program row and no PENDING/PROCESSING/UNKNOWN provisioning command (409). No
  review: with `confirmation` set to the organization's slug (400 without it) the request is inserted
  `APPROVED` (no reviewer, reason `OWNER_CONFIRMED_REASON`) and queues the
  `ORGANIZATION_PROGRAM_PROVISION` command (idempotency key `program-provision-<requestId>`) in the
  same transaction. A set-up sent before this still waits as PENDING and blocks another (409); a
  System Admin's approval re-checks the program and command, then queues the same command.

- TRANSFER_OWNERSHIP: no longer accepted (400). An organization may have several Owners, so an
  Owner makes a Business Developer another Owner (`PATCH …/staff/:userId`) instead. A request
  left pending from before can't be approved (409) and is rejected.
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
  "Applied without review: within the budget cap", audited as proposed then approved) and
  one durable command is queued in the same transaction, which the worker with
  `ORG_PROVISION_WORKER_ENABLED=true` executes. If not, it is a 409 naming how much still fits, and
  nothing is recorded: the Owner raises the cap first. So a top-up is never PENDING. With no reviewer
  to catch a duplicate, one runs at a time: while a top-up command is PENDING, PROCESSING or UNKNOWN,
  another is a 409, so a second click or a retry after a lost response never funds the program twice.
  An unknown chain outcome becomes UNKNOWN, is never retried, and waits for an operator. The budget
  only grows; a top-up raises how many points may be issued, no money moves.
- PROGRAM_CAP_CHANGE: the Owner's own decision, with no review (decided by Hiếu, 2026-12-13: a System
  Admin can't judge a merchant's budget; the risk is someone other than the Owner changing it, which
  the email code guards against). `{budgetCap}` is a positive whole
  number of points, different from the current cap, and not below what the program is already funded
  with (the sum above); otherwise 400. There is no other bound, up or down, and no limit on how
  often. Owner-only, and it needs an active program. Every change, up or down, needs the Owner to
  prove it is them with a code from their own sign-in email, like every change in
  `EMAIL_CODE_CHANGES` (see "Email code before sensitive changes" below): without an open window the
  request is a 403 `EMAIL_CODE_REQUIRED` and nothing is recorded. It applies on submission: inserted
  `APPROVED` (reason "Applied without review: changed by the Owner after email verification", no
  reviewer), `programs.budget_cap` updated in the same transaction, `expectedBudgetCap` kept in the
  payload. No worker and no chain call. A cap change
  still `PENDING` from before has no new path: a System Admin's approval applies it only if the cap
  hasn't moved since (409 otherwise).

Owner confirmation (OCT-407): an `UPDATE_EARN_RATE` and a program rule change carry `confirmation`, the
organization's slug typed exactly, beside `payload`; without it they are a 400 and nothing is recorded.
The request is inserted `APPROVED` with the reason "Applied without review: confirmed by the Owner"
(no reviewer; the Owner is the actor of both audit rows, and no `organization.change_request.decided`
event is sent, as for a top-up). `confirmation` is accepted only on these request types (400
otherwise) and is never stored. It guards against a slip, not a taken-over session, so a cap change
needs the email code instead.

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
  from archive. These are explicit enum values, added by migration 0018 for the two new types. A
  An Owner's request closes after notice; a System Admin's after the same notice, or at once (below).

## A business closes itself (#19)

Decided by Hiếu, 2026-12-17 (OCT-436 D1–D8 and the review of #264). Any Owner asks; a System Admin
approves; customers get notice before the organization is archived. OctaP can also close it itself.

- **Asking.** `POST /v1/console/organizations/:id/change-requests` `{requestType: 'DEACTIVATE',
  reason, confirmation}`: any active Owner (403 for a Business Developer), `confirmation` is the
  organization's slug typed exactly (400 otherwise), and the console guard asks for the email code
  first (`EMAIL_CODE_CHANGES`). The payload stays empty. One at a time: a second one while one waits
  or is scheduled is a 409.
- **Reading.** `GET /v1/console/organizations/:id/closure`, for any active Owner of an active or
  suspended organization: `state` (`NONE`, `PENDING`, `SCHEDULED`), the request, `closesAt`, `paused`,
  `canRequest` (nothing asked and the organization active), `noticeDays`, `refundsPending` and the
  figures a System Admin weighs for a suspension (`impactFigures`).
- **Taking it back.** `POST …/closure/cancel`, any Owner, also while suspended: a request still waiting
  is withdrawn, an approved one is cancelled before its date (`closes_at` cleared, copies given their
  own deadline back, `organization.closure_cancelled`, an email to each Owner). The vouchers ended and
  copies refunded at approval stay so; an Owner can duplicate an ended voucher. A 409 when there is
  neither.
- **Notice length** (`closureNoticeDays`), read at approval, when the notice starts: the longest
  `notice_days` among the organization's programs (30–90), never below
  `ORGANIZATION_CLOSURE_NOTICE_DAYS` (30, P2B 2019/1150 Art. 4.2). A program's notice raised while the
  request waited is the one members get.
- **Approval** (`scheduleClosure`) records `approvedAt`, `effectiveAt` and `noticeDays` in the payload
  and sets `organizations.closes_at` (migration 0095). Every copy members hold is capped at the closing
  date (`voucher_ownerships.capped_by_closure`, its own deadline kept in `expires_at_before_closure`),
  and so is every copy issued or confirmed during the notice (`deadlineBeforeClosing`). It sends
  `organization.closure_scheduled` (webhook and console notification) and emails each active Owner.
  The team sees `scheduledClosure` in `GET /v1/console/me`; the member portal shows the shop's
  `closesAt`. OctaP doesn't write to the business's customers: the business does.
- **Refunds** (`OrganizationClosureService`, from the closure worker): every voucher End now accepts
  that existed at approval is ended (#254), recorded as ended by the approving System Admin, and every
  unused copy bought with points claimed by then is refunded through the reversal of its claim,
  whatever its refund policy (`ReversalService`'s `closing` mode). The refunds are driven from the
  copies, so a crash between ending a voucher and refunding its copies loses nothing. A pass runs under
  the request's lock (`FOR UPDATE SKIP LOCKED`), so two workers never run one closing's pass at once.
  `refundsPending` stays set while anything is left, a copy whose use is still settling included, and
  each poll tries again until the date. A pass that ended or refunded something, the pass that
  finishes, and the first failing pass each write one `organization.closure_refunds` audit row, so a
  copy that keeps failing isn't recorded every minute for the whole notice. The first failure emails
  the Owners and OctaP's support (`OCTAP_SUPPORT_EMAIL`), once. Copies claimed during the notice
  aren't refunded: they are usable until the closing date, like given and free copies.
- **During the notice** (`requireNotClosing`, 409 `ORGANIZATION_CLOSING` with `closesAt`; the message
  carries no date, the console formats `closesAt`): no earn (a purchase below one point too), no new
  campaign, no campaign started or resumed, no license order and no license granted by a System Admin.
  Vouchers may still be created and go live, so customers can spend their points; redemptions, voucher
  use, refunds and reads go on. Sandbox earns aren't refused: they touch no member. Points and copies
  still unused on the closing date are lost. License time already paid isn't refunded. A license that
  expires, before or during the notice, doesn't stop redemptions or paid voucher claims until the
  closing date, and no renewal reminder is sent (`domain/licensing`, Closing).
- **Suspended during the notice** (`pauseClosure`, `resumeClosure`): the countdown pauses.
  `closes_at` is cleared (the date no longer holds), copies get their own deadline back, and `/me`
  shows the suspended organization's `scheduledClosure` as `{ closesAt: null, paused: true }`. The
  worker never archives it meanwhile. Reinstated, the date moves later by the time it was suspended,
  copies are capped at it, and `organization.closure_scheduled` goes out again.
- **Closing** (`OrganizationClosureWorker`, on the suspension worker's interval,
  `ORGANIZATION_SUSPENSION_POLL_INTERVAL_MS`): each pass refunds, then archives, each step on its own,
  and within each one closing failing leaves the others. Under the organization's lock, once,
  `archiveOrganization` sets `ARCHIVED`, cancels a scheduled suspension, queues `organization.closed`
  (the last event the endpoints get), then revokes the API keys, turns the webhook endpoints off,
  revokes pending invitations and cancels the organization's other pending change requests, with an
  `organization.archived` audit row counting each, and any copies still unrefunded. Nothing is retried
  after the archive (points can't be spent then): the closed email tells the Owners how many copies
  were left, and goes to OctaP's support too when any were.
- **After the archive** its active Owners find it in `/me` `archivedOrganizations` and keep reading its
  sealed records, read-only (`withSealedRecordsAccess`: the evidence list, history, a period, its
  check and its bundle). Every other console read stays closed. The member portal keeps showing
  customers their history.
- **OctaP closes it** (`POST /v1/platform/organizations/:id/change-requests`, `DEACTIVATE` with
  `{ reasonCode, immediate? }`), an active or suspended organization. `immediate: true` only for
  `SUSPECTED_FRAUD`, `SECURITY_INCIDENT` or `LEGAL_REQUEST` (400 otherwise): at approval the refunds
  run, then the archive (`OrganizationClosureService.closeNow`; the worker finishes either if it
  throws). Copies a refund refused are counted in the archive row and the closed email, as above. Any
  other closing gives the same notice as an Owner's, starting paused when the organization
  is suspended. The reason code stays internal.

License orders: approval cancels the organization's pending license orders, so a QR code shown before
it can't renew the license during the notice. Money sent to one anyway is an unmatched transfer
(`ORDER_CANCELED`) for a System Admin to refund. The approval's payload counts them
(`canceledLicenseOrders`).

Known gaps: the closing reason is free text (reason lists come in a later PR, Hiếu 2026-12-14). After
the archive, the daily evidence seal and its Drive copy keep running (`trust`).

## OctaP suspends an organization (OCT-439)

Decided by Hiếu, 2026-12-13: at once (0 days) only for `SUSPECTED_FRAUD`, `SECURITY_INCIDENT` and
`LEGAL_REQUEST`; one System Admin decides, with no second approval, since at-once is limited to those
reasons and every step is audited with the reason; an Owner may still ask to suspend their own
organization. This settles platform suspension on its own; closing a program stays with OCT-436.
Notice by default replaces OCT-436's "immediate" suspension; it stays reversible.

The notice length, decided by Hiếu, 2026-12-14: 0 days (at once, the three reasons above only) or
5–30 days, 7 by default (`MIN_`, `DEFAULT_` and `MAX_SUSPENSION_NOTICE_DAYS`).

- **5 at least:** Vietnam's Law on E-commerce 122/2025/QH15, Art. 17.2.g: "Thông báo cho người bán ít
  nhất 05 ngày trước khi tạm ngừng, chấm dứt hoặc áp đặt bất kỳ hạn chế nào đối với tài khoản người
  bán khi có lý do chính đáng".
- **7 by default:** the Amazon Business Solutions Agreement suspends a seller that fails to cure
  within 7 days of a cure notice.
- **30 at most:** the EU Platform-to-Business Regulation 2019/1150, Art. 4(2), asks 30 days' notice to
  end the whole service; AWS and Google Cloud give 30 days too. A suspension, which is reversible,
  needs no longer notice than ending the service.
- **At once:** Art. 17.2.e covers a request from a competent state agency (`LEGAL_REQUEST`). Fraud and
  security incidents stay at once: OctaP is not a "nền tảng thương mại điện tử trung gian" (Art. 3.4:
  a platform where others register accounts to sell goods or services; businesses run their loyalty
  program here, members buy at the business's own shop), and P2B Art. 4(4), the Stripe Services
  Agreement and the AWS Customer Agreement allow suspending at once for these.

Members (OCT-436 D4, D6):
OctaP tells no member, the shop does; while suspended, members keep and see their
points, vouchers and history, and the member portal shows the shop as `PAUSED`, but nothing can be
earned or redeemed (the shop's keys answer 403) until it is back. Points expire on their usual
dates, no sooner.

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
  0 or 5–30 and 7 when omitted, is how long before it takes effect. 0 suspends at once, and only
  `SUSPECTED_FRAUD`, `SECURITY_INCIDENT` and `LEGAL_REQUEST` may; 1–4 is refused (400 either way). ACTIVE only (409
  otherwise). A new suspension replaces one still scheduled, which becomes CANCELLED.
- POST `/v1/platform/organizations/:id/suspension/cancel` `{reason}` cancels the one scheduled (409
  when there is none).
- These are a System Admin's only way to suspend or reinstate: a platform-side SUSPEND or REINSTATE
  proposal is a 400 pointing here, since a reviewed request would skip the notice, the events and the
  email, and show the team why. An Owner may still ask to suspend their own organization.
- A schedule never outlives the status it was made for: reinstating, approving an older SUSPEND,
  REINSTATE or DEACTIVATE request, a new suspension, or the worker finding the organization no longer
  active, each cancels it in the same transaction (`cancelScheduledSuspension`), with an
  `organization.suspension_cancelled` event.
- Reading the impact is recorded in the organization's audit log (`platform.suspension_impact.read`).
  It counts ACTIVE customers only; activity is an earn or a redemption in the last 30 days; points are
  the confirmed balances of ACTIVE customers (expired points not yet swept still count); a voucher is
  live while ACTIVE and not past `expiresAt`.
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
- An email to each active Owner (`suspension-email.ts`, English then Vietnamese) when a suspension
  is scheduled, applied, cancelled or lifted: the date, the notice and `contactEmail`, never why.
  Queued in the change's own transaction (`outbound_emails`), so the email worker sends it, with
  retries; nothing is queued where email isn't set up.
- While scheduled, the organization works as usual, and `GET /v1/console/me` gives it a
  `scheduledSuspension` (`effectiveAt`, `notice`, `contactEmail`), for the console's banner.
- Once suspended, every route of the organization is a 403, its notification feed included, so the
  `organization.suspended` notification can't be opened there: the team reads the notice from
  `suspendedOrganizations` (below) and the Owner's email instead.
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

## Email code before sensitive changes

The list below was narrowed on 2026-12-13 (archiving a campaign's vouchers or a voucher batch,
turning a webhook endpoint on and choosing its events need no code, so their MCP tools work again);
decided by Hiếu, 2026-12-14. Changing an endpoint's events can't change where it sends: its URL is
fixed when it is added, and adding one is made in the console only.

A console change that affects the business's customers, or opens a way to their data, is in
`EMAIL_CODE_CHANGES` (`domain/identity/email-code-changes.ts`), under `/v1/console/organizations/:id/`.
Every change in it is refused to an AI app (point 4). Some need a code from the signed-in user's own
Google email first:

| Change | Route |
| --- | --- |
| Reversing a transaction | `POST transactions/:id/reverse` |
| Setting up the program, the budget cap, closing the organization | `POST change-requests` with `PROVISION_PROGRAM`, `PROGRAM_CAP_CHANGE` or `DEACTIVATE` |
| Inviting an Owner | `POST invitations` with `persona: 'BUSINESS_OWNER'` |
| A teammate's role, giving a suspended one access again | `PATCH staff/:userId` with `persona`, or with `ACTIVE` (suspending a Business Developer: no code; suspending an Owner: the staff route asks itself) |
| Asking to change the founder | `POST founder-change` |

The others are made in the console with no code (`noCodeInConsole`), decided by Khánh: an API key
and a Business Developer's invitation on 2026-12-19 (a live key on 2026-12-21), the rest on
2026-12-22:

| Change | Route |
| --- | --- |
| Block or unblock a member | `PATCH members/:memberId` with `status` (metadata alone: not listed) |
| Fixing a member's dispute | `POST disputes/:id/reverse`, `…/reissue`, `…/credit` |
| A member's level by hand | `PUT members/:memberId/level`, `DELETE members/:memberId/level/manual` |
| Membership levels and thresholds | `PUT membership` |
| What the sign-in page asks customers | `PUT sign-in-profile-fields` |
| Ending or archiving a campaign | `POST campaigns/:id/end`, `POST campaigns/:id/archive` (archiving its vouchers or a batch: not listed) |
| Editing an approved campaign | `PATCH campaigns/:id` on an ACTIVE or PAUSED campaign (a DRAFT: not refused). Not in the list: the route refuses an AI app under the campaign's lock |
| Creating an API key | `POST api-credentials` (renaming: not listed) |
| Adding a webhook endpoint, or changing its secret | `POST webhooks/endpoints`, `POST …/:id/rotate-secret` (its events, turning it on or off, a test or a replay: not listed) |
| Exporting customer data | `POST exports`, `POST export-jobs` |
| Which sites may host the customer sign-in popup | `PUT sign-in-origins` |
| Inviting a Business Developer | `POST invitations` |

Owner-only (`ownerOnly`, the route itself refuses a Business Developer, who is never asked for a
code): all of the first table, and a dispute fix, a level by hand, membership levels, ending,
archiving or editing an approved campaign, and inviting staff. Editing a member's metadata is
Owner-only too, but is not listed.

1. `POST …/verification-code` sends a 6-digit `SENSITIVE_CHANGE` code to the user's own sign-in
   email (any active member of the business; the one-time code limits apply). It answers the masked
   address, `expiresAt` and `resendAfter`.
2. `POST …/verification` with `{ code }` checks it: a wrong, expired or used code is a 400. A code is
   bound to the business it was asked for (`CodeTarget.scope`), so it never opens another. A right one
   opens a 30-minute window (`EMAIL_CODE_WINDOW_MS`; 10 minutes before 2026-12-22) for that user,
   that business and that console
   session (with a Google ID token instead of a session: that user), answers `{ verifiedUntil }`, and
   is audited as `console.email_code_verified`. One window covers every change that asks for a code
   for those 30 minutes, on purpose: several changes in a row need one code.
3. Without an open window, `ConsoleAccessGuard` refuses a change that asks for a code with 403
   `{ code: 'EMAIL_CODE_REQUIRED' }` before the route runs, so nothing changes. Someone outside the
   business, and a Business Developer making an Owner-only change (`ownerOnly`), gets the route's own
   refusal instead. The console asks for the code, then repeats the request. The budget cap change
   also checks, in `AdministrationService.propose`, that the guard saw an open window for this request
   (`ConsoleRequest.emailCodeVerified`), so a path that skipped the guard can't change the cap.
4. Of these, the MCP tools offered only blocking or unblocking a member and ending or archiving a
   campaign; those tools are gone from `@octap/mcp`, the AI app sends the user to the console. An MCP token never makes a listed change: preparing one is a 403 that says to use the console, and
   so is the change itself. The refusal names the email code only where the console asks for one. An export is a read for MCP (`McpReadAction`), so `export_csv` still works:
   MCP reads members anyway. An AI app passing a code along would weaken the check. The routes above
   that merchant servers call with an API key (`/v1/campaigns`, `/v1/rewards/voucher-batches`,
   `/v1/membership`) have no person to type a code and are not guarded.
5. Where codes are off (`OTP_DELIVERY` unset), asking for a code is a 503, so these changes can't be
   made there. A local Core uses `OTP_DELIVERY=mock`.
6. Under `OTP_DELIVERY=mock` nothing is emailed: every code, `SENSITIVE_CHANGE` included, is kept in
   `test_messages` and a System Admin can read it on the internal OTP site. That is staging's mode until
   SMTP is set up (`infra/README.md`), so there the check proves only that a System Admin can read the
   code, not that the user holds the inbox. Mainnet refuses mock.
7. When sending fails, only the 60-second resend wait is given back: the hourly limits stay used, so a
   failing mail server can't be asked again and again. If the server didn't answer in time, the code is
   kept, since the email may still arrive. Logs and `outbound_emails.last_error` hold the SMTP code
   only, never the server's text, and an email's address is masked once it is sent or given up.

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

Rejecting a change request (role gaps, Hiếu 2026-12-21): `POST /v1/platform/change-requests/:id/reject` takes `{ reasonCode, note }` from `CHANGE_REQUEST_REJECT_REASONS` (`OTHER` needs the note). The Owner reads the reason's words and the note in `reviewReason`, with `reviewReasonCode`, so they know what to fix; for `SUSPECTED_FRAUD` they read one plain sentence and no code or note. OctaP keeps both in `review_reason_code` and `review_note`. `{ reason }` alone still works as before. Organization applications are decided in the verification flow, not here.
