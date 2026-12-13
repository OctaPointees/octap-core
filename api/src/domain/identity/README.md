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
