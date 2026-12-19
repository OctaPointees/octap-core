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
- **Before any lookup.** The details check (`POST organization-requests/check`), the register lookup
  (`GET tax-ids/:taxId`) and applying first check the account may apply at all (a verified phone, its
  name, room under its limit), and then count against a per-minute allowance (429 past it): the details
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
company always waits for its certificate and a System Admin (step 3).

**A verified person.** A pass remembers the person on `system_users` (`identity_verified_at`, the
name read from the card, their CCCD encrypted, its last 4 and its lookup), the first time and only
if no other account has that CCCD. From then on, their new organizations are verified with it:
a household uses their own CCCD (a different one typed is a 409); a company needs no new eKYC when
its certificate names them (by CCCD, and by name as their card reads), and goes to a System Admin.
An organization made before the pass is verified with
`POST /v1/console/organizations/:id/verification/identity`; its verification state shows
`verifiedIdentity` when that fits (a household whose CCCD is theirs, or a company whose certificate
waiting for review names them). `GET
/v1/console/me/onboarding` shows `verifiedIdentity`, and a person's CCCD counts as theirs in the
one-account check.

**3. eKYC** (`organization-verification.service.ts`, `organization-verifications.repository.ts`). The
person who applied, while the organization waits for approval, or its Owner afterwards. A household
is verified by its owner. A company is verified by its legal representative, as its business
registration certificate names them, or by an Owner that representative authorized in writing, and
only once a System Admin confirms the certificate (and the letter):

- `POST /v1/console/organizations/:id/verification/certificate` (multipart: `file`, a PDF, JPEG, PNG
  or WebP up to 10 MB, checked by its first bytes; and, typed from it, `taxId`,
  `representativeName` and `nationalId`): the tax ID must be the company's, the CCCD no other
  account's. It is kept in `organization_registration_certificates`, the file encrypted like the
  eKYC photos and the CCCD like the organization's; a new one replaces one waiting (`REPLACED`).
  When the person's identity is verified already, the certificate must name them (409 otherwise,
  pointing to the representative's own account) and the company goes to a System Admin at once.
  Otherwise eKYC is next, and refused (409) until there is a certificate.
- eKYC checks the card against the certificate's representative, the name and the CCCD: a card that
  isn't theirs fails (`not_legal_representative`, whatever the eKYC service's confidence), so the
  Owner can send an authorization letter instead (below). A pass puts the representative on file and
  sends the company to a System Admin (`IN_REVIEW`), not `VERIFIED`.
- A company may have several legal representatives (Law on Enterprises 2020, Art. 12). The business
  register lookup (`RegisteredBusiness`) returns none of them, so the Owner types the one the
  certificate lists who is them, and the name match takes any representative given
  (`isListedRepresentative`); the System Admin checks it against the certificate.
- The System Admin sees the certificate in the queue and opens the file at
  `GET /v1/platform/verifications/:id/certificate` (audited). Approving accepts it (`ACCEPTED`,
  with the reason) and verifies the company; rejecting rejects both.

**An Owner who is not the legal representative** (decided by Hiếu, 2026-12-14) sends the certificate
again with `authorized=true` and an authorization letter (giấy uỷ quyền) the representative signed:

- multipart `authorizationLetter` (PDF, JPEG, PNG or WebP up to 10 MB, checked by its first bytes,
  as the certificate), `representativeFront` and `representativeBack` (the representative's CCCD,
  JPEG, PNG or WebP up to 8 MB, as eKYC photos), and the letter's `authorizationSignedOn` (within
  the last `AUTHORIZATION_LETTER_MAX_AGE_DAYS`, 365, not after today) and `authorizationExpiresOn`
  (after today, and at most `AUTHORIZATION_LETTER_MAX_VALIDITY_MONTHS`, 12, after signing: a letter
  valid "until replaced" is typed with that date), `YYYY-MM-DD` in Vietnam time. The representative's name and CCCD are typed from the
  certificate as before.
- The files are sealed and stored like the certificate's, on the same row, under the same
  `CERTIFICATE` consent (the letter and the representative's CCCD are part of the certificate review;
  no new consent version), and deleted with it: when replaced, `CERTIFICATE_FILE_RETENTION_DAYS`
  after the decision, or on withdrawn consent.
- eKYC then checks the Owner's own card against the CCCD they type (no name match against the
  representative); it stays on their account, not as the company's. Starting the liveness check needs
  no CCCD; the attempt that carries the photos does. A pass sends the company to a System Admin
  (`IN_REVIEW`). An Owner verified before goes there at once.
- The representative's CCCD is not the account's claim: one person can be the legal representative of
  several companies (Luật Doanh nghiệp 2020) and authorize someone at each, or verify their own. It is
  filed on the company for the review, but the one-account-per-CCCD rule skips a company whose
  certificate came with a letter; the Owner's own identity and the tax ID stay exclusive.
- The System Admin opens the letter at `GET /v1/platform/verifications/:id/authorization` and the
  representative's CCCD at `…/authorization/representative/front|back`. Each look is audited
  (`platform.registration_certificate.read` with `file: authorization`, and
  `platform.verification_photo.read` with `photo: representative-front|back`) and counts towards
  identity data alerts, as certificate and photo reads do. What to check:
  1. the letter is signed by a legal representative the certificate lists, and the signature matches
     their CCCD photos;
  2. it names the Owner and their CCCD, matching the Owner's eKYC;
  3. its scope is "đăng ký và quản trị tài khoản OctaP" (registering and administering the OctaP
     account);
  4. it is dated within the last 12 months and has an expiry;
  5. it carries the company seal, if the company uses one.
  6. the certificate's legal representative is the one dangkykinhdoanh.gov.vn lists for the tax ID
     (free; looked up by hand, also for a company that sent no letter): the tax ID lookup Core uses names
     no representative, so this is what catches an edited certificate;
  7. the representative agrees in the letter that OctaP processes their details and CCCD photos: the
     Owner's `CERTIFICATE` consent can't be given for them.
- **A template** (Vietnamese, with English under it; the Vietnamese prevails) is downloadable in the
  console, and a letter in the company's own words counts as long as it says the same. No official form
  was found for this letter. What it says rests on the Civil Code 2015 (91/2015/QH13): a legal entity may
  authorize an individual (Art. 138(1)); within the scope it states (Art. 141(1)); for the term it states,
  01 year when none (Arts. 140 and 563: the cap of 12 months is OctaP's policy, after that default, not a
  legal limit); passing it on, such as inviting other Owners, needs the principal's agreement (Art. 564);
  ending it early is the company's to report in writing (Art. 569(1)). The layout follows Stripe's
  Singapore letter of authorization.
- **Ended early or a new representative:** the company tells OctaP. Someone else takes over through a
  founder change, which ends the old letter; a System Admin can suspend the organization meanwhile.
- Approving sets `organizations.authorized_until` to the end of the expiry day (Vietnam time) and
  verifies the company; a letter already expired is refused (409). Once it passes, the identity
  retention sweep (`expireAuthorizations`, hourly) sets the company back to `NOT_VERIFIED`, audited
  `organization.authorization_expired`, so the existing `VERIFICATION_REQUIRED` guard asks the Owner
  for a new letter. A sweep, not a check on each read: one place changes the status, with an audit
  row, and every reader (console, guard, analytics) sees the same thing.
- **The next letter, before this one expires** (decided by Hiếu, 2026-12-14, after Khánh's review of
  #256): in the last `AUTHORIZATION_RENEWAL_WINDOW_DAYS` (30) the Owner sends the certificate with the
  next letter (`OrganizationVerification.canRenew`), without eKYC again (their identity is on file
  from the first one; refused, 409, if it isn't). The company stays `VERIFIED` meanwhile, and the
  letter waits in the System Admin's queue as a `renewal`. Approving it moves `authorized_until` and
  replaces the old certificate; rejecting it leaves the current letter in force, and the Owner may send
  another. If the old one expires first, the sweep sets the company to `IN_REVIEW` (not
  `NOT_VERIFIED`), since the next letter is already waiting, and keeps `authorized_until` (in the
  past) to say so: rejecting that letter then sets the company to `NOT_VERIFIED`, not `REJECTED`, so an
  Owner who renewed on time can send another, as one who sent none can. From `AUTHORIZATION_REMINDER_DAYS` (14)
  before the expiry the Owner has an `authorizationRenewal` open item (`urgent` from 3 days), until the
  next letter is sent. A change of legal
  representative (`UPDATE_IDENTITY`) resets the status and clears `authorized_until`, as before.
- **Only the founder** (`founding_owner_id`) sends the certificate and letter of an active company, or
  passes eKYC under a letter: another Owner gets a 409, and neither `canRenew` nor the open item.
  Someone else acting for the company becomes the founder first, where a System Admin checks their papers
  and the founder may object. A founder change ends the old founder's letter (`followFounder`; see
  `docs/console-google-login.md`).
- No notarised letter and no eKYC of the representative: OctaP holds no money for the business, and
  the eKYC rules for opening accounts (Circular 17/2024/TT-NHNN) cover payment accounts only. A
  signed letter checked against the representative's CCCD, by a System Admin, is the bar.

The steps of the check:

- `POST /v1/console/organizations/:id/verification/challenge`: Core asks the eKYC service for a
  liveness challenge and keeps who it is for in Redis (`ekyc:challenge:<sha256(token)>`) until it
  expires. It works once, for that person and that organization.
  A person, and an organization, start at most `CHALLENGES_PER_HOUR` (10, twice
  `VERIFICATION_ATTEMPTS`: every attempt plus a restart each) an hour; past it a 429. Each start asks
  the eKYC service for a challenge, and a submission it refuses spends one without counting as an
  attempt, so without the limit one account could keep the face models busy.
- `POST /v1/console/organizations/:id/verification/attempts` (multipart: `token`, `front`, `back`, `frames` in
  the challenge's order, `mirrored`, and `nationalId` for a household with no CCCD on file): Core
  checks access and that the typed CCCD is not another account's, then takes the challenge, and
  sends the photos with what the card must match: the representative's name, and the household's
  CCCD on file or typed, or the company certificate's. A pass with a typed CCCD stores it as the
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
  - `REVIEW`, or the `VERIFICATION_ATTEMPTS`th (5th) `FAILED`: `IN_REVIEW`, and the photos are kept for a
    System Admin in `organization_verification_evidence`, encrypted (AES-256-GCM, a derived key, the
    attempt's id as associated data), for at most 30 days (`VerificationEvidenceRetentionWorker`).
  - An earlier `FAILED`: the person tries again with a new challenge.
  - What counts towards `VERIFICATION_ATTEMPTS`: every `FAILED` try over the organization's life since
    the last System Admin decision, a `not_legal_representative` one included. A new certificate gives
    no more tries: otherwise failing, re-uploading and failing again would never reach a System Admin,
    and a slightly wrong name would give unlimited face checks against someone else's CCCD.
- `GET /v1/console/organizations/:id/verification`: the status, attempts left, the newest attempt,
  the organization's type, whether a CCCD is on file, the System Admin's reason once they decided,
  and `reviewEmail` (`VERIFICATION_REVIEW_EMAIL`, null when unset): where the person can send
  documents for a review by hand when the automatic check can't verify them.

A System Admin works the queue at `GET /v1/platform/verifications` (each item says if it is a
`renewal`, and `claimConflict`: `TAX_ID` or `NATIONAL_ID` when another account's approved or verified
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

### Verifying a company without a System Admin (not done)

Decided by Khánh, 2026-12-14 (#256): a company stays manual. A System Admin confirms every company
after the representative's eKYC. Verifying it automatically, as a household is, would need a trusted
source that names its legal representative, and no source Core can use does today. What was found
(2026-12-14), as background:

- **The law makes the name public.** Nghị định 168/2025/NĐ-CP, Art. 74(1): the legal representative's
  full name is published free on dangkykinhdoanh.gov.vn, and Art. 3(6) gives that data legal value.
  The certificate itself prints their ID number (Luật Doanh nghiệp 2020, Art. 28(3)).
- **No API for a private company.** Art. 74(3) and Art. 80 open the database to state agencies only;
  the portal's terms forbid trading its data without approval and any unauthorised access, so
  scraping it is not an option. The tax authority's lookup has a CAPTCHA. Paid extracts (20,000 VND
  each, Thông tư 47/2019/TT-BTC) are a manual request. Aggregators (masothue and the like) are not
  official, can lag, and reusing their personal data runs into Luật 91/2025/QH15. The VietQR lookup
  Core uses has no representative.
- **Reading the uploaded file (OCR) proves nothing**: an edited image reads as well as a genuine one.
  No QR code on the certificate is confirmed by any official text.
- **Usable later:**
  1. *The digitally signed certificate.* Registration offices now issue the certificate as a PDF
     signed by the office (Hà Nội from 15/4/2025, Công văn 3824/UBND-KT; TP.HCM from 25/10/2025,
     Thông báo 10441/TB-STC), "có giá trị pháp lý tương đương bản giấy". Core would check the PDF's
     signature against the issuing CA, read the representative's name and ID number from it, and
     compare them with eKYC. Free and automatic, for certificates issued that way; older ones, photos,
     a bad signature or a mismatch go to a System Admin as today. Needs a real signed PDF first, to
     pin the CA and the fields.
  2. *A company-data provider* that reads the national register (Know Your Customer Ltd, QCC): the
     representative by tax ID, for any company, at a price per lookup that is not public.

  Either would add an automatic branch before the System Admin's review, which would stay the
  fallback; an authorization letter would always go to it. Neither is planned.

### Organizations made before eKYC

Decided by Hiếu, 2026-12-14: an organization that is `ACTIVE` but not `VERIFIED` (made before eKYC,
approved by a System Admin without it, or set back by an identity change) is verified like a new one
before the console uses it again. The console guard (`verification-required.ts`, read by
`ConsoleAccessGuard` for the console session, the Google token and MCP tokens alike) answers any
request to it with 403 `VERIFICATION_REQUIRED` (`{ code, message, verificationStatus }`), for the
Owner and Business Developers, except:

- `GET /v1/console/organizations/:id`, and
- its own verification: `…/verification` and everything under it (consents, identity, certificate,
  challenge, attempts);
- closing it: `…/closure`, `…/closure/cancel`, and `POST …/change-requests` for `DEACTIVATE` only, so a
  business can always stop, and a letter that lapses during the notice doesn't hide the countdown;
- changing the founder: `…/founder-change` and what is under it, and `GET …/staff` to choose who, since
  a founder who left can't verify.

Only an active Owner can verify; a Business Developer waits for them. `IN_REVIEW` is blocked too: it
waits for OctaP. `GET /v1/console/me` gives each organization's `verificationStatus` and
`verificationRequired` (whether this block applies), so the console opens the verification page instead. Nothing else changes: the business's API keys, its customers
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
  check. `REVIEW_PHOTOS` is optional: without it an unsure check still goes to a System Admin, but
  no photos are kept. `CERTIFICATE` is required to upload one. Each give or withdraw is a row in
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

