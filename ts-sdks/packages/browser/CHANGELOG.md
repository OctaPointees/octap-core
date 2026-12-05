# Changelog

## 0.3.0

No change needed on your page: the new methods are additions. Needs a Core with OCT-280.

### Added

- Phone number (OCT-280): `sendPhoneCode({ phoneNumber, consent })` texts a code to a number the
  signed-in customer wants to add or change to, and `confirmPhone({ phoneNumber, code })` confirms it.
  The new number replaces the old one. Vietnamese mobile numbers only for now, kept as `+84…`. A number
  another customer has fails with status 409, a wrong or expired code with 400, and another code asked
  for too soon with 429. `SentPhoneCode` and `CustomerPhone` are exported.

### Changed

- A new customer now verifies a phone number on OctaP's sign-in page, with a code by SMS, before
  `signIn()` resolves. Nothing to change on your page: the popup still has 10 minutes. Customers who
  already have a number, or a membership at any business, aren't asked. A customer with a verified
  number who joins your business for the first time is asked once whether to share it with you (OCT-424).

## 0.2.1

Additive only: types for a use of several vouchers; nothing that worked before changes.

### Added

- Several vouchers with one signature (OCT-218): `signAndFinalizeVoucherUse` still signs one set of
  bytes; for a use of several vouchers, `signAndFinalizeVoucherUse<FinalizedVoucherUses>()` returns
  `vouchers`, `blockchainDigest` and `orderReference`. `FinalizedVoucherUse` gains `vouchers` and
  `orderReference` and keeps every field it had. `FinalizedVoucher` and `FinalizedVoucherUses` are
  exported.

## 0.2.0

Breaking. Upgrade together with `@octap/sdk` 0.4, whose `verifyCustomer` takes the new customer
token, and against a Core with OCT-394.

### Changed

- Customers sign in on OctaP's own page, in a popup (OCT-394). Your page no longer loads Google's
  script and never sees Google's token.
- `createOctapAuth({ organizationId })`: `googleClientId` is gone, and `apiBaseUrl` is optional
  (default `https://api.octap.biz`).
- Call `signIn()` from a click handler, or use `renderSignInButton()`: browsers block a popup opened
  any other way.
- `getIdToken()` returns a customer token signed by OctaP for your organization only, valid up to an
  hour. Check it on your backend with `@octap/sdk`'s `verifyCustomer`.
- Sessions saved by 0.1 are not restored: customers sign in again once after the upgrade.
- Error codes: `popup-blocked` is new, `nonce-mismatch` is gone.

### Added

- `DEFAULT_API_BASE_URL`.
- `signIn({ signal })` can be aborted.

### Setup

- Add your site's origin to your organization's sign-in origins in the console (`https://` only,
  plus `http://localhost` while developing). OctaP delivers a sign-in to no other page.

## 0.1.1

First published version. Google sign-in ran on the merchant's page, with the merchant's
`googleClientId`.
