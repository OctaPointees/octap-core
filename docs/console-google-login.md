# Console Google login

Set `CONSOLE_GOOGLE_CLIENT_ID` to the same Google OAuth Web client ID used by
the business/admin portal's `VITE_GOOGLE_CLIENT_ID`. Apply migrations 0014 through
0017 with `npm run db:migrate` before starting this version of Core. No OAuth
client secret is required for this Google Identity Services ID-token flow.

`POST /v1/console/auth/google` accepts `{ "idToken": "<Google ID token>" }`.
`GET /v1/console/me` accepts `Authorization: Bearer <Google ID token>`, or the console session below.
Both verify the credential using Google's library (signature/JWKS, issuer,
audience, expiry, verified email and authorized party). They return the public
`ConsoleIdentity` contract. No wallet is created.

## Console sessions (OCT-432)

Signing in also starts a console session, so a reload or a new tab stays signed in without asking
Google again (Google's automatic sign-in fails after a sign-out, with several accounts, or when FedCM
or site data is blocked).

- **The cookie.** `POST /auth/google` sets `octap_console_session`: a random id, `HttpOnly` (no
  script can read it), `SameSite=Lax`, `Secure` over HTTPS, path `/v1` (the admin console's `/v1/platform/**` routes need it too), for the session's
  absolute lifetime. The answer's `expiresAt` is when the session ends without activity.
- **The session.** Redis keeps the id's SHA-256, the user and the absolute end
  (`ConsoleSessionService`). It ends after `CONSOLE_SESSION_IDLE_MINUTES` without a request (120) and
  in any case `CONSOLE_SESSION_MAX_HOURS` after sign-in (168). Each request renews the idle period.
  Redis being wiped only means signing in again.
- **Each request.** With no `Authorization` header, `ConsoleAccessGuard` (and `/me`) uses the cookie.
  The identity is rebuilt from the database each time, so a removed membership, a suspended
  organization or a new system role applies to the next request. A bearer credential, when sent,
  wins: Google ID tokens and MCP access tokens keep working as before.
- **Forged requests.** A request authenticated by the cookie must send the header `X-OctaP-Console`
  (any value), else 403. Another site can't add a header to a form or a link, and a script on another
  origin can't send one without a CORS preflight. CORS answers credentials only to the origins in
  `CONSOLE_ORIGINS` (`https://dash.octap.biz,https://admin.octap.biz` on staging); every other origin
  still gets `*` without credentials. In development, Vite proxies `/v1` from the console's own
  origin, so `CONSOLE_ORIGINS` stays empty.
- **Signing out.** `POST /v1/console/auth/sign-out` ends the session and clears the cookie, whether
  or not one was open, so a reload in any tab shows the sign-in form.
- **Previews.** A `*.pages.dev` preview is another site than the API, so the cookie isn't sent there:
  a preview signs in with Google on each load, as before.

Core binds Google `sub` to a unique `system_users.google_subject`. First login
creates a SYSTEM_USER. An email collision with an unlinked legacy account
returns 409: an authorized administrator must verify ownership and attach its
Google subject through a controlled operation. There is no public linking or
self-promotion API. Never populate a subject from an unverified client claim.

Platform roles come only from `system_users.system_role`. Tenant personas come
only from active memberships in active organizations: OWNER maps to
BUSINESS_OWNER and BUSINESS_DEVELOPER maps to BUSINESS_DEVELOPER. Other legacy
membership roles remain stored but do not automatically receive portal access.
Membership reads run under the authenticated user's RLS context. Every refresh
reads current roles/memberships; identity responses contain no password hash,
Google subject, or arbitrary account metadata.

Protected console routes use ConsoleAccessGuard to verify the Google bearer credential, or the
console session, on every request. The organization repository rechecks the active membership, exact
persona and organization status inside its database transaction. Platform request
review requires SYSTEM_ADMIN in both the route guard and the transaction; a platform
administrator receives no implicit tenant membership.

## MCP access tokens (OCT-293)

An MCP host signs a user in through Core's OAuth flow (`/oauth/*`, see `api/src/domain/mcp-auth/README.md`)
and receives an `octap_mcp_…` access token. ConsoleAccessGuard accepts it like a Google ID token, but only
for GET requests, only on the organization it was issued for, and never on platform routes. Each request
reloads the user's memberships; a suspended membership or changed persona invalidates the token.

## Organization onboarding

- POST/GET `/v1/console/organization-requests`: submit a validated name/slug/profile
  and read the actor's own requests. Reserved slugs reject; slugs are unique. Applying needs a
  verified phone number and the person's name (`PUT /v1/console/me/profile`), an https `website` and
  `termsUrl` (real pages with content, the terms on the website's domain; `POST /v1/console/organization-requests/check`) and
  a `description` (1 to 1000 characters), room under the 5-organization limit, the owner's CCCD for a
  household or a tax ID found in the national register for a company (`GET
  /v1/console/tax-ids/:taxId`), and a CCCD and tax ID no other account has. An application whose
  applicant passes eKYC is approved with no System Admin. A company is verified by its legal
  representative, the account holder: they upload the business registration certificate
  (`POST /v1/console/organizations/:id/verification/certificate`), eKYC checks their card against
  the representative it names, and a System Admin confirms the certificate. A person verified once has their later organizations verified at once
  (`POST /v1/console/organizations/:id/verification/identity` for ones made before). See `api/src/domain/identity/README.md`, "Business
  onboarding and eKYC".
- GET `/v1/platform/organization-requests` and POST `/:id/approve` or `/:id/reject`:
  System Admin review. Approval atomically activates the pending organization, creates
  the applicant's OWNER membership and records the reviewer/time. Rejection requires
  a reason, archives the pending organization and creates no membership. Decisions
  are terminal (409 on replay), including concurrent decisions.
- GET `/v1/console/organizations/:id`: active Owner/Developer organization detail.
- PATCH `/:id/profile`, GET `/:id/staff`: Owner-only profile/staff operations. The profile
  route changes display details only (`name`, `logoUrl`, `termsUrl`, `description`); legal details change through an
  approved `UPDATE_IDENTITY` change request (see below).
- GET `/:id/api-credentials`: Owner/Developer listing of ACTIVE keys, with `createdAt` and
  `lastUsedAt`; never returns raw keys or key hashes. Lists are bounded to 100 rows.
- POST `/:id/api-credentials` (`{ name, scope?: 'read' | 'write' }`), PATCH `/:id/api-credentials/:keyId`
  (`{ name }`), DELETE `/:id/api-credentials/:keyId`: Owner/Developer. `scope` defaults to `read`;
  only the Owner creates `write` keys, and a Developer revokes or renames read keys only (403
  otherwise). A key's scopes are its access whoever holds it. The raw key is in the POST
  response only. DELETE marks the key REVOKED (the row stays) and is idempotent. At most 25 ACTIVE
  keys per organization (OCT-70).
- GET `/:id/vouchers`, GET `/:id/vouchers/:voucherId`: Owner/Developer view of the reward catalog.
  POST `/:id/vouchers` and PATCH `/:id/vouchers/:voucherId` (fields, or `{ status: 'ACTIVE' | 'PAUSED' }`):
  Owner/Developer; a Developer edits drafts only and cannot pause. A console create is always a `DRAFT`
  (any other `status` is a 400) and requires `pointsCost`. Another organization's voucher is a 404 (OCT-236).
- PATCH `/:id/settings` (`{ voucherApprovalRequired }`): Owner only. When on, a Developer activates
  nothing directly: POST `/:id/vouchers/:voucherId/submit` (Developer) puts a draft in
  `PENDING_APPROVAL`, `/withdraw` (Owner/Developer) takes it back, and `/approve`
  (`{ approvalRequestId }`) or `/reject` (`{ approvalRequestId, reason }`) are the Owner's. An API key
  asking for `ACTIVE` is queued the same way (OCT-59). `approvalRequestId` is the submission the Owner
  reviewed (`approval.id`, with its terms in `approval.snapshot`): a voucher withdrawn and submitted
  again since is a 409, so a decision never lands on terms the Owner hasn't seen (OCT-324). While
  approval is required, an Owner activating a draft (`PATCH { status: 'ACTIVE', expectedUpdatedAt }`)
  approves it as it is, so `expectedUpdatedAt` (its `updatedAt` as the Owner reviewed it) is required:
  missing is a 400, and a draft a Developer edited since is a 409.
- GET `/:id/license`: Owner/Developer view of the organization's license (plan, dates, state, entitlements) and
  usage; `GET /v1/console/license-plans` lists the plans on sale. The System Admin manages plans under
  `/v1/platform/license-plans`, reads any organization's license and renews it with
  `POST /v1/platform/organizations/:organizationId/license` (OCT-329). The Owner places orders to buy or renew under `/:id/license/orders` (OCT-330).
- POST/GET `/:id/voucher-batches`, GET `/:id/voucher-batches/:batchId`, POST `…/:batchId/activate` and
  `…/:batchId/archive`: Owner/Developer, with the same rules as single vouchers. Activating as a
  Developer while approval is required sends the batch's drafts to `PENDING_APPROVAL` (OCT-303).
  The Owner's activation also approves what waits for approval. It sends `{ seen: [{ voucherId,
  updatedAt }] }`, the vouchers as the Owner reviewed them: a waiting voucher, or a draft while approval
  is required, that isn't listed or changed since (edited, or withdrawn and submitted again) is
  `failed`, with the reason (OCT-324). POST `…/:batchId/pause` and
  `…/resume`: Owner only. Archiving makes the batch's never-live vouchers `ARCHIVED`.

This is the CREATE_ORGANIZATION portion of the coordinated governance workflow.
Worker-backed program provisioning and member directory are implemented in OCT-36/OCT-71.
Status/ownership governance is implemented in OCT-208. Wildcard DNS and credential issuance UI remain separate work.
Do not treat organization approval as a provisioned on-chain program.

## Invitations

Owner-only POST/GET `/v1/console/organizations/:id/invitations` creates/lists Developer
invitations. POST `/:id/invitations/:invitationId/revoke` revokes a pending invitation.
A token consists of 32 random bytes; only its SHA-256 hash is stored. The raw token is
returned once at creation. Email is normalized. An existing pending invitation rejects
with 409; expired pending rows are retired so an Owner can invite again. Migration
0016 changes the old unconditional organization/email index into a pending-only unique
index, retaining accepted/revoked history. Invitations and change requests enable RLS
with no public policies: only the server's explicitly authorized workflows may access
them, not the anon/authenticated Data API roles.

POST `/v1/console/invitations/:token/accept` requires a verified Google bearer token,
matching current verified Google email, a pending/unexpired invitation, active
organization, and an inviter who is still an active Owner. It creates/reactivates only
BUSINESS_DEVELOPER membership and marks the invitation accepted atomically. Existing
active membership is not overwritten. Bad tokens are 404; consumed/revoked/expired
ones are 410; unauthorized actors/tenants are 403. No password/account-claim form is introduced.
The invitee must also have a verified phone number (`POST /v1/console/me/phone/code`, then
`POST /v1/console/me/phone`): without one the answer is 409 with `code: 'PHONE_REQUIRED'`, the
invitation stays pending, and the same link works once the number is verified. Every team member is
tied to a phone number this way; only an organization's first Owner also passes eKYC, at applying.

With email set up (`SMTP_*`, `OUTBOUND_EMAIL_KEY`, `BUSINESS_CONSOLE_URL`), Core also emails the link
(`BUSINESS_CONSOLE_URL/?invitation=<token>`): the email is queued in the invitation's transaction and
tried for up to 3 seconds before the answer, then by the worker with retries. Each invitation
carries `emailDelivery` (`SENDING`, `SENT`, `FAILED`, or null without email). POST
`/:id/invitations/:invitationId/resend` (Owner, pending invitations) issues a new token, emails it,
and drops the old link and its unsent email; revoking drops an unsent email too. The response still
returns the token, so the Owner can always share the link by hand.

Public wire shapes live in @octap/contracts. Portal methods are not part of the customer Browser SDK.
Web's real routes currently call Core directly with fetch and Google ID tokens; no
OctaP SDK is installed in Web. The old mock dashboards are opt-in demo routes.
Google subject binding and explicit platform role provisioning remain separate from
invitation acceptance. No bootstrap email/domain rule grants System Admin automatically.

## OCT-63 staff access and first Owner

An organization may have several Owners and several Business Developers. Ownership is never
transferred. Invitations are always for Business Developers, and any Owner makes a Developer another
Owner. The founder (`organizations.founding_owner_id`: the applicant, or the first Owner a System
Admin assigned; migration 0094 fills it in for existing organizations) is the only Owner who changes
another Owner's access. Nobody changes the founder's access, and nobody changes their own. Only the
founder passes eKYC, at applying; everyone who joins later verifies a phone number before accepting.

**Changing the founder.** When the business is sold or the founder leaves, another active Owner
becomes the founder through a System Admin, never by the team alone:

- `POST /v1/console/organizations/:organizationId/founder-change` (Owner, email code; multipart
  `targetUserId`, `reason` and 1–5 `documents`: PDF, JPEG, PNG or WebP, 10 MB each). The founder asks
  for any other Owner; another Owner asks when the founder can't (for themself or someone else). The
  documents show the change: for a company with the same tax ID, the registration naming the new
  legal representative, or an authorization letter and the representative's CCCD; for a household,
  the registration naming the new head. A different tax ID is a different business: not this route.
  One at a time per organization (409). It is a `TRANSFER_OWNERSHIP` change request with
  `payload.version: 2`, sealed files in `founder_change_documents`.
- `GET …/founder-change` shows the newest one to Owners (`FounderChange`: `PENDING`,
  `AWAITING_VERIFICATION`, `APPLIED`, `REJECTED`, `CANCELLED`). While it waits for the System Admin,
  the founder may object to one another Owner asked for (`POST …/founder-change/objection
  { reason }`); the System Admin sees it in the request's payload. Nobody is emailed. The Owner who
  asked, or the founder, cancels with `POST …/founder-change/cancel`.
- The System Admin opens each file at `GET /v1/platform/change-requests/:id/documents/:documentId`
  (audited) and decides with the usual `approve`/`reject`. Approval needs the new founder still an
  active Owner (409), and applies at once when they are a verified person; otherwise it waits for
  their eKYC. There is no waiting period. Applying sets `founding_owner_id`, audits
  `organization.founder_changed`, and deletes the files (as do rejecting and cancelling). The old
  founder stays an Owner, and the new founder may then change their access.
- For a company, approving also says what the documents show: `authorization: { signedOn, expiresOn }`
  for the new founder's authorization letter, or `null` when they are the legal representative (400
  without it). When the change applies, `organizations.authorized_until` follows it: the old founder's
  certificate and letter, in force or waiting for review, become `REPLACED` and their files are deleted.
  If the old founder's letter was in review, the company is `NOT_VERIFIED` and the new founder verifies it.
- **The person's own eKYC** (`/v1/console/me/verification`, `…/challenge { consentVersion }`,
  `…/attempts`): for someone who never passed eKYC, it checks their CCCD and full name, as typed,
  against the card, with liveness and a face match. A pass makes them a verified person
  (`system_users.identity_*`, one CCCD per account) and applies any founder change approved for them.
  No photos are kept (`person_verifications` holds the outcome, reasons, scores and the CCCD's last
  four digits), `VERIFICATION_ATTEMPTS` attempts that don't pass end it, and an unsure answer counts
  as one: the person then emails documents for a review by hand. A transfer of ownership asked for
  before founders existed (no `version`) can still only be rejected.

Owner-only `PATCH /v1/console/organizations/:organizationId/staff/:userId` accepts exactly one
change: `{ "status": "ACTIVE" | "SUSPENDED" }`, or `{ "persona": "BUSINESS_OWNER" |
"BUSINESS_DEVELOPER" }` (audited as `staff.role_changed`). Any Owner may change a Business Developer;
an Owner as the target needs the founder (403 otherwise), and the founder or the caller as the
target is always a 403. The staff list marks the founder (`founder: true`). Restoring access,
changing anyone's role and suspending an Owner need the email code (403 `EMAIL_CODE_REQUIRED`);
suspending a Business Developer doesn't, so cleaning up after an incident stays fast.
Authorization and the update run in
one transaction, locking the organization before its memberships. System Admin
status does not bypass tenant membership. Suspension revokes pending invitations
for that account's stored email; acceptance also rejects invitations issued at or before
the suspension, even if Google reports a newer verified email. Owners can explicitly
restore access or issue a new invitation. The existing Team page provides Suspend/Restore controls.

System Admin-only `POST /v1/platform/organizations/:organizationId/owner` accepts
`{ "systemUserId": "<uuid>" }` for an existing Google-bound account. It creates the
first Owner of an ACTIVE organization, including promoting an existing Developer.
Any existing Owner membership, even suspended, rejects this bootstrap with 409.
Concurrent attempts serialize on the organization. Pending applications must use
the approval workflow. That Owner becomes the founder, and it is recorded in the audit log
(`organization.owner_assigned`). Once an
organization has an Owner, that Owner promotes a Business Developer to add another. There is no bootstrap form in Web.

## Organization setup types and deferred CCCD verification

Migration 0017 adds nullable `organization_type` (INDIVIDUAL_HOUSEHOLD / COMPANY)
and `representative_name`. Existing organizations keep a null type. New requests must
choose explicitly. Individual/household requests require a representative name;
companies require their legal name and business registration/tax number. Inputs are
format-checked, not verified against a civil/business registry. An established type
never changes; a legacy organization with a null type can be classified once.

## Display details vs legal details (OCT-281)

`PATCH /v1/console/organizations/:id/profile` is Owner-only and applies at once. It takes
`name` (2–160 characters) and `logoUrl` (an `https:` URL up to 2048 characters, or `null` to
remove it); send at least one. The logo is a URL the Owner hosts: Core stores no image.

Legal details are `legalName`, `taxId`, `representativeName`, `nationalId` (CCCD) and the
one-time `organizationType`. They change only through an `UPDATE_IDENTITY` change request
(`POST /v1/console/organizations/:id/change-requests`, or the platform route for a System
Admin) that a System Admin approves. The profile route accepts a legal field only when it
equals the stored value, so a form that re-sends the whole profile keeps working; a CCCD, a
type, or any changed value is a 400 naming the change-request route.

An organization has at most one pending `UPDATE_IDENTITY` request (409 otherwise). The
request is checked against the rules above for the details that would result, and records
the current details. Approval fails with 409 when they changed since submission. A new CCCD
never enters the request's payload, which keeps only its last four digits: the ciphertext
waits in `organization_change_request_secrets` (RLS, no policies), encrypted like
`organization_identity_details` with the organization id as associated data, so approval
moves it there unchanged. Either decision deletes that row.

Optional 12-digit CCCD values live in `organization_identity_details`, encrypted with
AES-256-GCM using fresh IVs and organization-ID associated data. The table enables RLS
with no public policies. Only Core's authorized server workflows access it. Applicant
and platform request listings return a last-four mask, never ciphertext or plaintext.
Organization detail returns the mask only to Owners; Developers do not receive it.
A replacement CCCD goes through an approved `UPDATE_IDENTITY` request; omitting it preserves
the stored value. No verification flag can be set through these requests. There is no
plaintext CCCD read endpoint.

Set `ORGANIZATION_IDENTITY_ENCRYPTION_KEY` to a stable, secret, base64-encoded 32-byte
key on Core only. Generate it once with a cryptographically secure random generator
and retain it in secret management; never place it in Vite configuration or commit it.
Do not overwrite the key on restart: existing ciphertext depends on it. Key rotation
must retain the old key until data has been re-encrypted. Missing/malformed keys reject
CCCD writes with 503 and roll back the entire operation. Requests without CCCD do not
require the key.

Organization approval establishes portal membership, not verified civil identity,
company registration, or a provisioned Sui program. CCCD document verification and
resumable server-side onboarding drafts are still separate future work.

## Operator bootstrap and explicit account linking

After migrations and `npm run build`, use `scripts/console-operator.mjs` on a trusted
operator host with Core's `DATABASE_URL` and `CONSOLE_GOOGLE_CLIENT_ID`. The target
person supplies a freshly issued Google ID token for this same OAuth client. Pass
it via stdin from secure input; never put it in arguments, logs or version control.
The script verifies the token with the same Google verifier as console login.

### Obtain a fresh Google ID token

Use the existing business portal with the same public Google OAuth Web client ID as
Core's `CONSOLE_GOOGLE_CLIENT_ID`. Its origin must be registered in Google's
Authorized JavaScript origins. This procedure needs no client secret or token-display UI.

1. On a trusted development machine, open the portal and browser DevTools **Network**
   panel before signing in. Clear earlier requests so an old credential is not selected.
2. Click **Sign in with Google** and choose the intended account. Find the portal's
   POST `/v1/console/auth/google` request. In **Payload / Request Payload**, copy only
   the `idToken` string value (without JSON quotes). A legacy account can return 409;
   the request still contains the Google credential needed for explicit linking.
3. Run the operator command promptly on the trusted operator host. Paste the value
   into masked input and pipe it through stdin, as shown below. Do not copy a cURL
   command, place the token in shell arguments/history, capture it in screenshots,
   export a HAR, or send it through an issue, chat or shared log.
4. Clear the token from the clipboard and DevTools after use. If it expires, repeat
   Google sign-in; do not use a Google API access token or an old Network request.

PowerShell example, from the Core repository after build, using a development
database and an existing restricted audit directory:

```powershell
$operatorToken = Read-Host 'Paste the fresh Google ID token' -AsSecureString
try {
  $operatorCredential = [System.Net.NetworkCredential]::new('', $operatorToken)
  $operatorCredential.Password | node --env-file=.env scripts/console-operator.mjs --action bootstrap-admin --operator 'Your name' --reason 'Initial development admin' --audit-file 'D:\secure\console-audit.jsonl'
  if ($LASTEXITCODE -ne 0) { throw 'Operator action did not report success; inspect its audit record.' }
} finally {
  $operatorToken.Dispose()
  Remove-Variable operatorToken, operatorCredential -ErrorAction SilentlyContinue
}
```

For an existing legacy administrator, use `--action link --user-id EXISTING_USER_UUID`
instead of bootstrap. To select a legacy account when creating the first administrator,
add `--user-id EXISTING_USER_UUID` to bootstrap explicitly. Never obtain a subject by
decoding the token yourself: the script verifies it against Google before changing data.
The credential exists briefly in process memory for stdin transport; masked input
avoids placing its value in shell history or on screen.

The documented flow does not establish real-account acceptance by itself. Run and
inspect the script's successful audit record with a real Google account on a development
database after merge; keep that acceptance criterion open until it has been done.

### Operator commands and audit

Command shape (pipe the token securely into stdin):

```text
node --env-file=.env scripts/console-operator.mjs --action bootstrap-admin --operator NAME --reason REASON --audit-file ABSOLUTE_AUDIT_PATH
node --env-file=.env scripts/console-operator.mjs --action link --user-id EXISTING_USER_UUID --operator NAME --reason REASON --audit-file ABSOLUTE_AUDIT_PATH
```

`bootstrap-admin` creates the first SYSTEM_ADMIN or promotes the already Google-bound
user. For a legacy email collision, explicitly include `--user-id EXISTING_USER_UUID`;
it never links by email automatically. It refuses bootstrap once any admin exists.
`link` requires a selected existing user ID, preserves the current system role and
matches its email to the verified Google identity. It refuses a different existing
subject or a subject owned by another user. To link an existing legacy admin use
`link`, since that admin already counts as provisioned. No public provisioning endpoint
or email/domain allowlist is added. Keep database access limited to trusted operators.

The append-only JSONL audit file records operation ID, time, supplied operator/reason,
OS username, host, action, target ID, and before/after email, role and Google subject.
Tokens and password hashes are never recorded. `prepared` is flushed before commit;
a failed audit write rolls back the mutation. `committed` confirms success; a prepared
entry without committed (or failed-or-commit-unconfirmed) requires checking the database
before retrying. Serializable transactions prevent two simultaneous initial admins.
Retain the file outside the repository with restricted permissions and your operational
logs; the supplied name is operator attribution, not an independently authenticated actor.

## After organization approval

Approval creates an ACTIVE organization and its Owner membership, not an on-chain
program or merchant API credential.

The program comes from a change request: the Owner submits `PROVISION_PROGRAM` with the
terms they choose (`earnBps`, `expiryDays`, `totalBudget`) to
POST `/v1/console/organizations/:id/change-requests`, and a System Admin approves or rejects it
with a reason. Approval queues the provisioning command, which the worker with
`ORG_PROVISION_WORKER_ENABLED=true` runs; the Owner hears `program.provisioned` (or
`program.provision.failed`) on the console stream and their webhooks. Configure the Sui
program-admin and issuer signer settings per docs/kms-signer.md and fund the testnet signers
before approving. There is no direct provisioning route or script.

For a merchant API credential, on a configured operator host, after build, run:

```text
node --env-file=.env scripts/seed-dev-credential.mjs ORGANIZATION_UUID CREDENTIAL_NAME
```
The credential command prints the raw merchant key once: store it in server-side secret
management, never Web/Vite config or logs shared with reviewers. It grants read/write/admin
merchant scopes; it does not grant a human SYSTEM_ADMIN role. The Developer portal reads
safe credential metadata only. Start the configured chain-submit worker for earn/redeem
processing. These commands are operator steps; approval alone is not an end-to-end earn test.


## Requested slug history

Creation snapshots the requested slug in `organization_change_requests.payload.requestedSlug`.
Application listings show that value without exposing the raw request payload. Rejection still
archives the organization and releases its public slug for another application. Decisions also
snapshot the current slug for older pending requests that lack the field, before replacing it.
Historical rows already rejected without a snapshot fall back to their stored organization slug;
the original lost value cannot be reconstructed safely from the organization name. No migration
or guess at historical slugs is performed.
