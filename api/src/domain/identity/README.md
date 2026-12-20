# Identity domain

Google-based zkLogin via Enoki: resolves a real Sui address for an end user, and builds the
sponsored on-chain transaction boundary redemption will sign.

- `console-session.service.ts`: console sessions (OCT-432). Console sign-in with Google starts one,
  so the business and admin consoles stay signed in across reloads without Google. The cookie, the
  CSRF header and CORS are in `api/rest/console-session.cookie.ts` and `console-cors.ts`;
  `docs/console-google-login.md` describes the whole flow.
- `identity.service.ts`: customer sign-in on Core's own page (OCT-394). `startSignIn()` serves
  `GET /v1/identity/sign-in`, which `@octap/browser-sdk` opens in a popup with the organization, the
  page's origin and the public half of the page's ephemeral key. It refuses an origin that is not in
  the organization's `sign_in_origins`, asks Enoki for the zkLogin nonce for that key, and holds the
  request in Redis for 10 minutes. The page runs Google Identity Services for
  `CUSTOMER_GOOGLE_CLIENT_ID`, whose only authorized origin is Core, and posts the credential to
  `completeSignIn()` (`POST /v1/identity/sign-in/complete`). That call is single-use per request: it
  checks Google's signature and audience, and that the token's nonce is this request's. It then
  re-checks the origin, resolves the zkLogin address through Enoki, binds a global `customers` row,
  enrolls the customer (refusing an organization or customer that is not ACTIVE, again under row
  locks), and builds the zkLogin proof for the page's key. The page posts the result to the opener,
  with `postMessage` targeted at the allowed origin only: the customer, the proof, and a
  `customerToken` (`customer-token.ts`, HS256 with `CUSTOMER_TOKEN_SIGNING_KEY`, `aud` = the
  organization, at most an hour and never past the signing session). Google's id_token never
  leaves Core. `verifyCustomer()` is the merchant backend's check of that token, behind the API-key
  guard: it refuses a token issued for another organization, so a customer signed in at one
  merchant is never signed in at another, and re-reads the customer and membership for `active`.
  Every merchant shares one Google client on purpose: the zkLogin address is derived from `aud`, so
  per-merchant clients would give one customer a different address at each merchant.
- **A customer and their memberships.** `customers` is the person behind one zkLogin address:
  email, picture and status, from Google. What a business knows of them is on their membership of
  that business, `organization_customers`: the name, the phone number and when it was verified,
  when they agreed to give the business their details (`info_consent_at`), and the details below. One
  customer can give each business a different name and number; within one business a number belongs
  to one member only (`org_customer_phone_idx`). Every business sees only its own membership's
  values, in the member directory, its search, the members CSV and voucher copies.
- **Sign-up at a business (OCT-280, OCT-424).** `completeSignIn()` binds the customer and keeps
  Google's email and picture (an email another customer has is left out). A customer who isn't a
  member of this business yet, new to OctaP or not, doesn't join at once: it builds the proof, keeps
  it in Redis under the same request for what is left of the 10 minutes, and answers
  `{ phoneRequired: true, displayName }` with Google's name. The page then asks for the name to give
  this business (filled with Google's), a Vietnamese mobile number, the details the business asks for
  and the customer's agreement to give it all of that (`sendSignInPhoneCode`, a `PHONE_VERIFY` code
  from `domain/otp`), then the code (`verifySignInPhone`). Only a right code makes the membership,
  with the name, the number, `phone_verified_at`, `info_consent_at` and the details, once. A number
  another member of this business has gets a code like any other and is refused (409) only after the
  right code, so the sign-in page never tells whose number belongs to a member. Where codes are off
  (`OTP_DELIVERY`/`OTP_CODE_KEY` unset), a customer new to the business is told at once that new
  accounts can't be created here (503), before the proof is made; a local Core needs
  `OTP_DELIVERY=mock` for anyone new to sign in. A member is never asked again, and Google's name never
  renames them. A phone step left in Redis by the old share step (`step: 'SHARE'`) is refused, and
  that sign-in starts again.
- **Changing the number later.** `customer-phone.service.ts` lets a signed-in member add or change
  their number at the business whose customer token they use (`POST /v1/identity/phone/send`,
  `…/confirm`, called by `@octap/browser-sdk`); the new number replaces, and so frees, the old one
  there, and other businesses keep theirs. The member portal shows the name and number of the newest
  membership that has one, and stopping sharing at a business clears its number. Rules and messages
  shared by both are in `customer-phone.ts`.
- **Details asked at sign-up (`sign-in-profile.ts`).** Besides name and phone, each business chooses
  what its sign-in page asks a customer new to it for: `DATE_OF_BIRTH`, `GENDER` (`MALE`, `FEMALE`,
  `OTHER`), `ADDRESS` (up to 200 characters), `OCCUPATION` (up to 100 characters),
  `MONTHLY_INCOME` (VND bands `UNDER_5M`, `FROM_5M_TO_10M`, `FROM_10M_TO_20M`, `FROM_20M_TO_50M`,
  `OVER_50M`) and `MARITAL_STATUS` (`SINGLE`, `MARRIED`, `DIVORCED`, `WIDOWED`), in
  `organizations.sign_in_profile_fields`, managed by the Owner or a Business Developer through
  `GET`/`PUT /v1/console/organizations/:id/sign-in-profile-fields` and audited as
  `organization.sign_in_profile_fields_updated`. The page shows only those, in that order, each
  optional ("Prefer not to say" sends nothing). `sendSignInPhoneCode` checks them before a code is
  sent (a detail the business doesn't ask for is a 400), the phone step keeps them with the name, and
  `verifySignInPhone` puts them on the new membership. The MCP console tools never return them.
- **Offers per channel.** The same list may hold `MARKETING_EMAIL`, `MARKETING_SMS` and
  `MARKETING_ZALO`: the page then shows, after the required agreement and apart from it, an unticked
  box "Send me offers by …" for each. Ticking none is fine. A ticked box (`marketingEmail`,
  `marketingSms`, `marketingZalo` on `POST /v1/identity/sign-in/phone`) for a channel the business
  doesn't ask about is a 400. `verifySignInPhone` sets that channel's
  `organization_customers.<channel>_marketing_consent_at` to the moment the customer agreed. The console
  member shows them as `marketingConsent`, and the members CSV as its last three columns. On the member
  portal, `PUT /v1/me/programs/:membershipId/marketing` (`{ channel, consent }`) turns one channel on,
  only if the shop asks about it, or off, always; each change is audited as
  `member.marketing_consent_given` or `…_withdrawn`. A business sends offers only on a channel with a
  time.
- `sign-in-origins.ts`: what an allowed origin is (https, or http on localhost for development,
  nothing but scheme, host and port), managed by the Owner or a Business Developer through
  `GET`/`PUT /v1/console/organizations/:id/sign-in-origins`, audited as
  `organization.sign_in_origins_updated`.
- `sponsored-transaction.service.ts`: `previewSponsoredRedeem()` builds `credit_account::redeem`'s
  transaction kind (via `infra/clients/sui/sui-transaction-builder.client.ts`, which holds no
  signer) and asks Enoki to sponsor gas for it, scoped to that one Move call target. Returns bytes
  for the end user to zkLogin-sign; does not execute anything or touch credits/ownership state —
  that bookkeeping is OCT-55 ("Complete Customer-Signed POS Redemption"), which calls this service
  rather than duplicating it. Not yet wired to a controller for the same reason: there is no
  lookup yet from an `organizationEndUserId` to a Sui `CreditAccount` id, since that join is part
  of OCT-55's scope.

There is no password, and the customer token authorizes nothing on its own: a sensitive action
(claim, voucher use) is authorized by the end user's own zkLogin signature on that specific
transaction, which only the merchant page holding the ephemeral key can make. Reads that still need a caller identity (balance, voucher history) remain
behind the existing API-key tenant guard until a real customer-session mechanism is separately
scoped — this domain does not invent one.

Persistence is `infra/db/repositories/identity.repository.ts`; HTTP is
`api/rest/identity.controller.ts` with the page in `customer-sign-in.page.ts`: `IdentityController`
is deliberately not behind `@Tenant()`/`@Scopes()` since the caller never holds a merchant API
credential, and is limited per client IP instead; `CustomerVerificationController` takes the organization from the API key. Vendor access is
`infra/clients/enoki/enoki.client.ts` (`ENOKI_API_KEY`, safe in the HTTP process — it's an app
credential, not a signer key) and `infra/clients/sui/sui-transaction-builder.client.ts` (no key at
all, separate from the worker-only `SuiClientService`).

## Business onboarding and eKYC

What a business user does after the Google sign-in, before their organization is live. The Web
side is the business app's onboarding; the eKYC service itself is `ekyc/README.md`.

**1. Phone number** (`console-phone.service.ts`). `POST /v1/console/me/phone/code` sends a 6-digit code
(one-time codes, OCT-423, purpose `PHONE_VERIFY`) to a Vietnamese mobile number;
`POST /v1/console/me/phone` with the code makes it the user's verified number
(`system_users.phone_number`, unique: 409 when another account has it, told only after the right
code). `PUT /v1/console/me/profile { firstName, lastName }` sets the person's own name (1 to 80
characters each; `full_name` becomes "lastName firstName", the Vietnamese order). `GET
/v1/console/me/onboarding` says what is left: the number, the name, and how many organizations the
user holds against the limit.

**2. Applying** (`POST /v1/console/organization-requests`, as before) now also needs:

- a verified phone number and a first name (409 otherwise; a System Admin applying for someone
  skips both);
- for a household, the owner's `nationalId` (CCCD) and `representativeName`, unless the person's
  identity is verified already (see "A verified person" below); for a company, `taxId` and
  `legalName`. A company's legal representative is the account holder: a `representativeName` sent
  is ignored, and their name (as their card reads, once verified) is kept. A company's `address`
  sent is ignored: it is the register's;
- `website`, the business's https website, required for both types: the Owner can change it
  through the profile route but not remove it. A company sends only its tax ID: Core looks it up
  in the national business register (`infra/clients/vietqr`, VietQR's public lookup) and takes the
  company's name and address from it, never typed ones. An unknown tax ID, or a company the
  register doesn't list as operating, is refused. Answers are kept in Redis: a day before asking
  again, and up to 30 days as a fallback while the register can't be reached. With the register
  down and nothing kept, the application still goes in, with no legal name or address, and can't
  be approved (409) until a System Admin fills them in from the register
  (`POST /v1/platform/organizations/:id/register`: 503 while it is still down, 400 if it now
  refuses the company; audited as `organization.register_filled`). `GET /v1/console/tax-ids/:taxId`
  shows the register's entry before applying (404 unknown, 503 unreachable);
- `termsUrl`, an https link to the business's terms of use, and `description`, what the business
  does (1 to 1000 characters). Core opens the terms page and the website (`infra/clients/web`): each
  must be a public `https:` page (no IP literal, no private address, checked again on every redirect
  and at connect time), answer 2xx with HTML or text, and have content. The terms must be on the
  website's domain (same registrable domain, so `help.example.vn` fits `www.example.vn`).
  Organizations made before the website was required may have none until the Owner adds one.
  `POST /v1/console/organization-requests/check` runs the same check on the form's details step,
  with the tax ID or CCCD rule below, so the person learns of a clash before the last step; the profile route runs it when
  either link changes. Both are required and are display details: the Owner changes them
  through the profile route, without a change request, but can't clear them. Organizations made
  before they were required may have neither until the Owner adds them;
- room under the limit: an account holds at most its organization limit, counting the ones it owns
  and the ones waiting for approval. Every account has the default, Core's `ORGANIZATIONS_PER_ACCOUNT`
  setting (5 unless set, at most 50). A System Admin can give one account its own limit, 1 to 50 and
  not below what it holds, or the default back, with a reason:
  `GET /v1/platform/users?email=` finds the account, and
  `PUT /v1/platform/users/:userId/organization-limit` (`{ limit, reason }`, `limit: null` for the
  default) sets it. Each change is kept in `account_organization_limit_changes` (the account's, not an
  organization's audit log), and `GET /v1/console/me/onboarding` shows the person the limit that applies;
- a CCCD and a tax ID that no other account's **approved or verified** organization holds
  (`onboarding-rules.ts`; a CCCD also no other verified person's). An application still waiting and
  not verified holds nothing, so no one can squat a company's tax ID or a person's CCCD by applying
  with it and stopping there. The clash is settled when one of them is approved or verified:
  `requireClaimsFreeToVerify` refuses verifying an organization (an eKYC pass, verifying with an
  identity, a System Admin's eKYC approval) or approving its application while another account's
  approved or verified organization holds its tax ID or CCCD, and checks it before starting eKYC, so
  a squatting application can't go further and a System Admin rejects it. A CCCD is compared by
  `organization_identity_details.national_id_lookup`, an HMAC under a key derived from
  `ORGANIZATION_IDENTITY_ENCRYPTION_KEY`, since the stored one is encrypted with a random IV. Rows
  stored before the column existed have no lookup until `npm run identity:rotate-key` fills them in
  (run it once after deploying); until then they are not compared, and such a household can't be
  verified with an owner's identity (no silent overwrite of what may be someone else's CCCD): it
  verifies with eKYC.
- **Before any lookup.** The details check (`POST organization-requests/check`) and the register lookup
  (`GET tax-ids/:taxId`) first check the account has room under its organization limit; applying also
  needs a verified phone and the person's name. (The form asks the phone and the name after the details
  step, so the early checks can't require them.) Then each counts against a per-minute allowance (429 past it): the details
  check and applying share `ONBOARDING_CHECKS_PER_MINUTE` (10 a person a minute); the register lookup
  has its own `TAX_ID_LOOKUPS_PER_MINUTE` (20), since the form looks a tax ID up as it is typed and a
  typo shouldn't use up the details check. Enough to fix a typo several times, too few to sweep CCCDs
  or tax IDs, or to use Core to fetch pages or ask VietQR's register at will. The website check ends at its 8-second
  deadline whatever the server sends.
- **Phone codes.** A console user's code is `CONSOLE_PHONE_VERIFY`, bound to their account: a code
  asked for a customer's number (`PHONE_VERIFY`), or for another account, never verifies it.

The answer is `{ id, organizationId, verificationStatus }`: the organization exists from now on.
It is `NOT_VERIFIED`, and can't be used until step 3 passes or a System Admin approves it, unless
it is a household of a person verified already: then it is `VERIFIED` and approved at once. A
company waits for its certificate (step 3).

**A verified person.** A pass remembers the person on `system_users` (`identity_verified_at`, the
name read from the card, their CCCD encrypted, its last 4 and its lookup), the first time and only
if no other account has that CCCD. From then on, their new organizations are verified with it:
a household uses their own CCCD (a different one typed is a 409); a company needs no new eKYC, only
its certificate naming them (step 3).
An organization made before the pass is verified with
`POST /v1/console/organizations/:id/verification/identity`; its verification state shows
`verifiedIdentity` when that fits (a household whose CCCD is theirs; a company is verified by its
certificate instead, 409). `GET
/v1/console/me/onboarding` shows `verifiedIdentity`, and a person's CCCD counts as theirs in the
one-account check.

**3. eKYC** (`organization-verification.service.ts`, `organization-verifications.repository.ts`). The
person who applied, while the organization waits for approval, or its Owner afterwards. A household
is verified by its owner's eKYC. A company is verified, with no System Admin, once eKYC proved who
the person is and its business registration certificate names them as a legal representative
(decided by Khánh, 2026-12-19):

- **The person first.** eKYC checks their own card against the CCCD they type (no name to match: it
  proves the person, not the company). A pass remembers them on their account (below); the company
  stays `NOT_VERIFIED`. A person verified before skips this.
- **Then the certificate.** `POST /v1/console/organizations/:id/verification/certificate` (multipart
  `file`: a PDF, JPEG, PNG or WebP up to 10 MB, checked by its first bytes; nothing typed). Refused
  (409) before anything is read unless the organization is a company open to verification, the
  `CERTIFICATE` consent is given, the person's identity is on file, and their CCCD and the company's
  tax ID are no other account's. Core sends the file to the eKYC service
  (`POST /v1/certificates/read`, `EkycClient.readCertificate`), which reads it (the PDF's text where
  it has one, else OCR) and keeps nothing, and compares what it read (`certificateCheck`):
  - nothing readable as a certificate, no tax ID or no representative: `certificate_unreadable`;
  - another tax ID than the company's: `tax_id_mismatch`;
  - no legal representative with the person's CCCD, or with it but under another name than their
    card's (`isListedRepresentative`): `not_legal_representative`;
  - theirs by tax ID and name, but with no 12-digit CCCD readable for them (issued under their old
    9-digit CMND, or OCR missed the number): no try is used; it waits for a System Admin (`PENDING`, the
    organization `IN_REVIEW`), who checks it and the business register. Approving verifies the company;
    rejecting sends it back (`NOT_VERIFIED`, with the reason), not final.

  A private enterprise (doanh nghiệp tư nhân) has no legal representative section: its owner is its
  legal representative (Law on Enterprises 2020, Art. 190), so the owner it lists counts.

  A match keeps the certificate (`ACCEPTED`, in `organization_registration_certificates`, the file
  sealed like the eKYC photos, the CCCD like the organization's; one before it is `REPLACED`), files
  the representative on the organization, verifies it, and approves a waiting application, audited
  `organization.certificate_checked`. Anything else is a failed try (`organization_verifications`,
  `challenge_id` `certificate:<uuid>`, with the reasons), counted towards `VERIFICATION_ATTEMPTS` like
  a failed eKYC, and nothing is kept. A file the service can't open is a 400 and the service being down
  a 503, neither counted.
- A company may have several legal representatives (Law on Enterprises 2020, Art. 12): any one of
  them verifies it.
- **An Owner who is not the legal representative** (an authorized person). Their own identity is
  verified by eKYC first, as for a representative: the letter must name them. Then
  `POST /v1/console/organizations/:id/verification/authorization` (multipart: `certificate`, `letter`
  (the giấy uỷ quyền the representative signed), `representativeFront` and `representativeBack` (that
  representative's CCCD), each a PDF or a photo up to 10 MB, and `representativeName` and
  `representativeNationalId` as typed). It needs the `CERTIFICATE` consent, refuses the person's own
  CCCD as the representative's (they upload the certificate themselves), and uses no try: the tries
  don't stop it. The certificate is kept as a `PENDING` `organization_registration_certificates` row
  with the representative as typed (replacing any earlier one); the letter and the CCCD photos go in
  `organization_authorization_papers`, one sealed file (the row's id as associated data) tied to that
  certificate, whose status is theirs. OCR reads the certificate for the System Admin when it can
  (`certificate_read`: tax ID, company, each representative's name and CCCD's last 4); one it can't
  read is still sent. The organization goes `IN_REVIEW` (`OrganizationVerification.authorization`),
  audited `organization.authorization_sent`.
- The System Admin finds it in the queue (`PlatformVerification.authorization`: the files, who sent
  them as eKYC proved, what OCR read), opens each paper at
  `GET /v1/platform/verifications/:id/papers/:name` (`letter`, `representative-front`,
  `representative-back`; audited `platform.authorization_paper.read`, counted towards identity data
  alerts) and the certificate as below, checks the signature and the seal against the certificate and
  the CCCD, and decides: approving verifies the company with the typed representative on file (and
  approves a waiting application); rejecting rejects the papers and returns the organization to
  `NOT_VERIFIED` with the reason, to send corrected ones (a waiting application stays open). The files
  go with the certificate's: `CERTIFICATE_FILE_RETENTION_DAYS` after the decision, at once when
  replaced, or when the `CERTIFICATE` consent is withdrawn (which also takes waiting papers out of the
  queue). Decided by Khánh, 2026-12-19, replacing the email of these papers.
- The System Admin opens a kept certificate at `GET /v1/platform/verifications/:id/certificate`
  (audited, counted towards identity data alerts).
- Not checked: the certificate's digital signature, or that the registry issued it. A forged
  certificate that names the person passes; the person who uploads it carries that (the terms of use),
  and the file is kept for it.

The steps of the check:

- `POST /v1/console/organizations/:id/verification/challenge`: Core asks the eKYC service for a
  liveness challenge and keeps who it is for in Redis (`ekyc:challenge:<sha256(token)>`) until it
  expires. It works once, for that person and that organization.
  A person, and an organization, start at most `CHALLENGES_PER_HOUR` (10, twice
  `VERIFICATION_ATTEMPTS`: every attempt plus a restart each) an hour; past it a 429. Each start asks
  the eKYC service for a challenge, and a submission it refuses spends one without counting as an
  attempt, so without the limit one account could keep the face models busy.
- `POST /v1/console/organizations/:id/verification/card-check` (multipart: `front`, `back`): the CCCD
  photos read alone by the eKYC service (`/v1/id-cards/read`), before the challenge, so photos that would
  send the attempt to review are taken again first. Answers `{ readable, issues }`: the card's own reasons
  (`id_unreadable`, `id_read_by_ocr_only`, `id_sources_disagree`, `id_expired`, `portrait_not_found`),
  then hints why (`blurry`, `glare`, `rotated`). Same access and consent as a challenge; uses no try,
  keeps nothing; `CARD_CHECKS_PER_HOUR` (20) a person, then a 429. The person's own check (founder
  change) has `POST /v1/console/me/verification/card-check`, with `consentVersion`. Core waits up to 120 s
  for the eKYC service: a card it can't read runs every fallback, and it serves one request at a time.
- `POST /v1/console/organizations/:id/verification/attempts` (multipart: `token`, `front`, `back`, `frames` in
  the challenge's order, `mirrored`, and `nationalId` for a household with no CCCD on file): Core
  checks access and that the typed CCCD is not another account's, then takes the challenge, and
  sends the photos with what the card must match: for a household, the owner's name and its CCCD on
  file or typed; for a company, the person's own typed CCCD. A pass with a typed CCCD stores it as the
  organization's, encrypted.
- The answer is stored in `organization_verifications` (outcome, reasons, what was read from the card
  without the full CCCD or the address, the scores), and decides `organizations.verification_status`:
  - `PASSED`: `VERIFIED`. A waiting application is approved at once, with no reviewer (audited as
    `SYSTEM`): the Owner membership and the trial, as a System Admin's approval does. If its tax ID or
    CCCD became another account's meanwhile (`claimClash`; `begin` checks it before eKYC), the try is
    still kept, with the reason `claim_conflict` (`CLAIM_CONFLICT_REASON`), and goes to a System Admin
    (`IN_REVIEW`) instead of verifying. A CCCD typed for the check is filed even then (the card proved
    it), so the queue's `claimConflict` shows the clash and approving is refused; it is not kept as the
    person's identity.
  - `FAILED`, or `REVIEW` (the service couldn't decide): a failed try, with its reasons. The person
    tries again with a new challenge. Nothing goes to a System Admin and no photo is kept (decided by
    Khánh, 2026-12-19: a failed try is the person's, never quietly OctaP's work).
  - After the `VERIFICATION_ATTEMPTS`th (5th) failed try, a new challenge is refused (409): the person
    emails their documents with the organization's ID to `reviewEmail`, and a System Admin verifies or
    rejects it by hand (`PlatformVerificationDetail.attemptsUsedUp`, then the queue's approve and
    reject routes, with a reason, audited `byHand`). Approving also approves a waiting application;
    rejecting is final, as from the queue.
  - What counts towards `VERIFICATION_ATTEMPTS`: every `FAILED` or `REVIEW` try over the organization's
    life since the last System Admin decision, a failed certificate included. A new
    certificate gives no more tries: otherwise failing, re-uploading and failing again would never end,
    and a slightly wrong name would give unlimited face checks against someone else's CCCD.
  - Checks that went to review before this (an unsure answer, or a 5th fail) stay in the queue with their
    photos in `organization_verification_evidence` (AES-256-GCM, a derived key, the attempt's id as
    associated data) until decided or past 30 days (`VerificationEvidenceRetentionWorker`). Nothing
    adds to that table now.
- `GET /v1/console/organizations/:id/verification`: the status, attempts left, the newest attempt,
  the organization's type, whether a CCCD is on file, the System Admin's reason once they decided,
  and `reviewEmail` (`VERIFICATION_REVIEW_EMAIL`, null when unset): where the person sends their
  documents, with the organization's ID, once the tries are used up; and `authorization`, an
  authorized person's newest papers (waiting, accepted, or rejected with the reason).

A System Admin works the queue at `GET /v1/platform/verifications` (checks left `IN_REVIEW` before
2026-12-19; each item gives `claimConflict`: `TAX_ID` or `NATIONAL_ID` when another account's approved or verified
organization holds it, so approving would be refused), looks at a photo with
`GET /v1/platform/verifications/:organizationId/photos/:name` (each look is in the organization's
audit log), and decides with `POST .../approve | reject { reason }`: `VERIFIED` or `REJECTED`, and a
waiting application is approved or rejected with it. A rejection is final: the person can't try
again, and the rejected application leaves the queue. The photos are deleted either way. The
application routes still work as before, so a System Admin can approve an organization without eKYC
(while `EKYC_URL` is unset, the only way).

A changed representative, CCCD or type (an approved `UPDATE_IDENTITY`) sets the status back to
`NOT_VERIFIED`: the check was of the old person. The Enterprise plan is only sold to a `COMPANY`
that is `VERIFIED` (409 otherwise).

Not open to MCP: these are the person's own steps.

### Verifying a company by its certificate

Decided by Khánh, 2026-12-19, in place of the 2026-12-14 decision that a System Admin confirms every
company: the certificate is read by OCR on OctaP's own eKYC service (not a third-party model: the
certificate and the CCCD on it stay inside OctaP), and a match with the person's eKYC verifies the
company. What weighed (found 2026-12-14):

- **The law makes the name public.** Nghị định 168/2025/NĐ-CP, Art. 74(1): the legal representative's
  full name is published free on dangkykinhdoanh.gov.vn. The certificate prints their ID number
  (Luật Doanh nghiệp 2020, Art. 28(3)).
- **No API for a private company.** Art. 74(3) and Art. 80 open the database to state agencies only;
  scraping the portal is forbidden by its terms. The VietQR lookup Core uses has no representative.
- **OCR proves what the file says, not that it is genuine**: an edited image reads as well. The bar
  is the person's own eKYC plus a certificate that names them, with the file kept as evidence; a
  forgery is the uploader's liability.
- **Stronger later:** the digitally signed PDF certificate registration offices now issue (Hà Nội from
  15/4/2025, TP.HCM from 25/10/2025) could have its signature checked against the issuing CA; or a
  company-data provider could give the representative by tax ID. A small bank transfer matching the
  company's account name is being discussed. None is planned.

### Organizations made before eKYC

Decided by Hiếu, 2026-12-14: an organization that is `ACTIVE` but not `VERIFIED` (made before eKYC,
approved by a System Admin without it, or set back by an identity change) is verified like a new one
before the console uses it again. The console guard (`verification-required.ts`, read by
`ConsoleAccessGuard` for the console session, the Google token and MCP tokens alike) answers any
request to it with 403 `VERIFICATION_REQUIRED` (`{ code, message, verificationStatus }`), for the
Owner and Business Developers, except:

- `GET /v1/console/organizations/:id`;
- its own verification: `…/verification` and everything under it (consents, identity, certificate,
  challenge, attempts), and the email code (`POST …/verification-code`);
- closing it (#19): `POST …/change-requests` with `requestType: DEACTIVATE` (no other type),
  `…/closure` and `…/closure/cancel`, so a business made before eKYC
  can close without verifying;
- a founder change (`…/founder-change`, `…/objection`, `…/cancel`, and `GET …/staff` to choose who),
  so a company isn't stuck when the founder it rested on leaves.

Only an active Owner can verify; a Business Developer waits for them. `IN_REVIEW` is blocked too: it
waits for OctaP. `GET /v1/console/me` gives each organization's `verificationStatus` and
`verificationRequired` (the guard's own rule: not `VERIFIED`, where eKYC is set up), so the console
opens the verification page instead, and only where the guard would refuse. Nothing else changes: the business's API keys, its customers
(earning, redeeming, the member portal), webhook deliveries and the workers keep running, so no
customer is cut off while the Owner verifies. Where eKYC isn't set up (`EKYC_URL`,
`EKYC_SERVICE_KEY`), there is nothing to verify with and nothing is blocked.

**OctaP's own test and demo organizations** don't use a real CCCD. Once eKYC is on, mark them
`VERIFIED` with `npm run identity:mark-test-verified -- --reason "<why>" [--apply] <slug|id>...`
(after `npm run build`, with the API's `DATABASE_URL`): a dry run by default, refused on mainnet, and
each one gets an `organization.verification.marked_for_testing` audit row by the system with the
reason. Never for a real business.

### Protecting identity data

- **Consent, per purpose** (`PUT /v1/console/organizations/:id/verification/consents`, version
  `IDENTITY_CONSENT_VERSION`). `BIOMETRIC_CHECK` (face match and liveness) is required to start a
  check. `REVIEW_PHOTOS` is optional and keeps nothing now (no try's photos are kept since
  2026-12-19); withdrawing it still deletes photos kept for a check left in review before then. `CERTIFICATE` is required to upload one. Each give or withdraw is a row in
  `identity_consents` (append-only) and an `organization.identity_consent` audit entry. Withdrawing
  deletes what the purpose covered: the kept photos, or the certificates' files (and a certificate
  not decided yet, before any check). A new wording version asks again.
- **Retention.** Photos: deleted on the decision, or after `VERIFICATION_EVIDENCE_RETENTION_DAYS`.
  A certificate's file: at once when replaced, `CERTIFICATE_FILE_RETENTION_DAYS` after its decision;
  what was typed from it stays. A rejected application decides its waiting certificate (`REJECTED`).
  One never sent to review (an abandoned application) is marked `REJECTED` and its file deleted
  `CERTIFICATE_FILE_RETENTION_DAYS` after its upload; one in review stays. The date of birth read from a card: removed on the decision, or after
  `VERIFICATION_DETAILS_RETENTION_DAYS` when not in review. `VerificationEvidenceRetentionWorker`
  does all three hourly.
- **Storage.** `IdentityFileStore`: the identity-files bucket when `IDENTITY_FILES_BUCKET` is set
  (`evidence/<attempt>`, `certificates/<certificate>`), else the row. Sealed by Core either way.
- **Encryption and rotation.** `OrganizationIdentityCipher` writes `v2` CCCDs and `OIK2` files that
  carry the key's id, and reads older keys from `ORGANIZATION_IDENTITY_PREVIOUS_KEYS`. Lookups use
  `ORGANIZATION_IDENTITY_LOOKUP_KEY` when set, so they survive a rotation. `npm run identity:rotate-key`
  (`identity-key-rotation.ts`) rewrites every CCCD and file under the current key and recomputes
  lookups; running it twice is harmless. Staging steps: infra/README.md.
- **Watching looks.** Each look at a photo or certificate is audited. `IdentityAlertsRepository`
  raises `MANY_READS` (one System Admin past `IDENTITY_READS_ALERT_PER_HOUR`, default 30) and
  `READ_OUTSIDE_REVIEW` (files of an organization not in review and with no application waiting).
  Both log `[identity-alert]` and show as `identityDataAlert` open items until resolved
  (`POST /v1/platform/identity-alerts/:id/resolve`). Files past their retention by over 2 hours show
  as one `identityRetentionOverdue` item. `IdentityAlertEmailWorker` (worker) emails each new alert once, and a daily reminder while
  files are overdue, to `IDENTITY_ALERT_EMAIL` through the outbound email queue (`domain/mail`);
  without that setting or email delivery, nothing is emailed. `GET /v1/platform/identity-access?days=` lists who looked
  at what.

