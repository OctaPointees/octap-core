# Changelog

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
