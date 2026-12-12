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
  re-checks the origin, resolves the zkLogin address through Enoki, binds a global `end_users` row,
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
- **Phone number (OCT-280).** `completeSignIn()` binds the end user and keeps Google's email, name and
  picture on them (an email another customer has is left out). A customer with no number and no
  membership anywhere is new: instead of enrolling, it builds the proof, keeps it in Redis under the
  same request for what is left of the 10 minutes, and answers `{ phoneRequired: true, displayName }`
  with Google's name. The page then asks for the customer's name (filled with Google's), a Vietnamese
  mobile number and the customer's consent to share it (`sendSignInPhoneCode`, a `PHONE_VERIFY` code
  from `domain/otp`) and the code (`verifySignInPhone`): only a right code sets the number,
  `phone_verified_at` and `phone_consent_at`, enrolls and returns the result, once. A name other than
  Google's is saved then too, with `metadata.ownName`: from then on Google's name no longer replaces
  it at sign-in. A
  number another customer has gets a code like any other and is refused (409) only after the right
  code, so the sign-in page never tells whose number belongs to an OctaP customer. Where codes are
  off (`OTP_DELIVERY`/`OTP_CODE_KEY` unset), a new customer is told at once that new accounts can't
  be created here (503), before the proof is made; a local Core needs `OTP_DELIVERY=mock` for
  anyone new to sign in. Customers
  who joined before this have a membership, so they are never asked. `customer-phone.service.ts`
  lets a signed-in customer add or change their number later with their customer token
  (`POST /v1/identity/phone/send`, `…/confirm`, called by `@octap/browser-sdk`); the new number
  replaces, and so frees, the old one. Rules and messages shared by both are in `customer-phone.ts`.
- **Phone consent per business (OCT-424).** A customer shares their number with each business
  separately: `organization_end_users.phone_consent_at`. The console member directory, its search
  and the members CSV show `phoneNumber` and `phoneVerifiedAt` only with that business's consent
  (`sharedPhone` in `members.repository.ts`), otherwise null. Sign-up gives consent to the business
  signed up at. A customer with a verified number who joins another business is asked once on the
  sign-in page: `completeSignIn()` answers `{ phoneShareRequired, phoneNumberEnding }` and
  `shareSignInPhone()` (`POST /v1/identity/sign-in/phone/share`, no code) enrolls them with consent or
  without. Adding or changing a number later gives consent to the business whose customer token was
  used; a business that had it keeps it, for the new number too. `end_users.phone_consent_at` keeps
  only the first consent.
- **Details asked at sign-up (`sign-in-profile.ts`).** Besides name and phone, each business chooses
  what its sign-in page asks a new customer for: `DATE_OF_BIRTH`, `GENDER` (`MALE`, `FEMALE`,
  `OTHER`), `ADDRESS` (up to 200 characters), in `organizations.sign_in_profile_fields`, managed by the
  Owner or a Business Developer through `GET`/`PUT /v1/console/organizations/:id/sign-in-profile-fields`
  and audited as `organization.sign_in_profile_fields_updated`. The page shows only those, in that order,
  each optional. `sendSignInPhoneCode` checks them before a code is sent (a detail the business doesn't
  ask for is a 400), the phone step keeps them with the name, and `verifySignInPhone` saves them on
  `end_users` once the number is verified. The customer shares exactly the details they filled in with
  that business (`organization_end_users.shared_profile_fields`, under the same consent box as the
  number): the member directory and the members CSV show a detail only when it was shared with that
  business (`sharedProfile` in `members.repository.ts`). Only new customers are asked; a customer who
  already has a number isn't, as with the phone step.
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
