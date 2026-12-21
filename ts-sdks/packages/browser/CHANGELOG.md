# Changelog

## Unreleased

## 0.6.0

Needs Core with the signing frame that answers `signMany` (the release after 2026-12-21). Against an
older Core, `signTransactions` fails with `signer-unavailable`; everything else works as in 0.5.0.

### Added

- **One confirmation for a whole checkout.** `signTransactions(transactionBytes[], { order })` signs up
  to 5 transactions with one OctaP box: it lists every point amount and voucher Core says they spend,
  and one Confirm signs them all (Cancel signs none). Pass `order` (`currency`, `subtotal`, `total`, in
  minor units) at Pay: the box then shows your order apart, under your store's name, and its button
  reads **Confirm and pay**. The order is shown, never signed. Each transaction still settles on its
  own: finalize each.
- `finalizeVoucherUse(use, signature)` finalizes a voucher use signed with `signTransactions`.
- Types `OrderSummary` and `SignTransactionsOptions`.

## 0.5.0

Upgrade before Core's signing frame starts asking customers to confirm: on the old 30-second
timeout, a real confirm wait reads as `signer-unavailable`.

### Changed

- **The customer confirms before anything is signed.** `signTransaction`, `signAndFinalize` and
  `signAndFinalizeVoucherUse` now show OctaP's own confirmation over your page: what the transaction
  does, in OctaP's words (the points it spends, the voucher it buys or the vouchers it uses), with
  **Cancel** and **Confirm** (in Vietnamese when the customer's browser asks for it, else English). The frame signs only after the customer's own click, so a page can no
  longer spend a customer's points without the customer's click on OctaP's confirmation. (A page that
  hides the frame and puts its own button under Confirm is a known gap; see Core's roadmap.) The frame is laid over the page
  (`position: fixed`, top `z-index`) only while it asks, then hidden again. Call these only from the
  customer's action, such as a click; you no longer need a confirmation step of your own.
- A signature waits up to 5 minutes once the customer is asked (it was 30 seconds for the frame to
  answer), well inside the 10 minutes OctaP keeps the prepared transaction.
- Questions come one at a time: two signatures asked at once show the second only after the first is
  answered, so a double click can't confirm something the customer hasn't read. A signature waiting its
  turn has the same 5 minutes, counted from when it was asked.
- A signature the SDK gives up on (timeout) is cancelled in the frame too: its confirmation closes, or
  is skipped if it was still queued, nothing is signed for it, and the next signature is asked at once.
  If the frame itself loads again mid-confirmation, everything in flight fails with
  `signer-unavailable` and the frame is hidden, so the page is never left covered.
- Close a native `<dialog>` opened with `showModal()` before you call these: it sits in the browser's
  top layer, above the frame. Library modals (Radix, shadcn) need nothing: the frame stays clickable.

### Added

- Error code `signing-timed-out`: the customer was asked and didn't answer within 5 minutes. Nothing was
  signed; the confirmation is closed. It used to be `signer-unavailable`, which read as an outage.
- Error code `signing-declined`: the customer cancelled in the confirmation. Nothing was signed and
  nothing was spent. The reserved points stay held for up to 30 minutes, then return to the customer's
  balance (a new reserve or balance read releases them); let them try again.

### Fixed

- `signTransaction` (and so `signAndFinalize`) completes a sandbox redemption. When your server
  reserves with an `octap_test_` key, Core returns placeholder bytes, not a Sui transaction; the SDK
  refused them as unreadable, so a store couldn't run its checkout in the sandbox. It now answers
  `'sandbox'` for them at once, without asking OctaP, and Core settles the sandbox digest with it.
  Real transactions are signed as before, and Core never accepts this signature for one.

## 0.4.0

Needs a Core with the signing frame (`GET /v1/identity/signer`). Upgrade, and if your site sends a
Content Security Policy, allow OctaP's API in `frame-src`. Customers signed in with 0.3 sign in again
once.

### Changed

- The customer's signing key now lives in a hidden frame on OctaP's origin, never in your page. It is
  a P-256 browser key that cannot be exported, and the frame signs only a transaction OctaP prepared
  for your organization: a key made on your site can't be used at another store. Signing asks OctaP
  first, so each signature makes one extra request.
- `sessionStorage` (or memory) now keeps the key's public half instead of its private half.
- Sign-out, and a new sign-in, delete the old key from the frame.

### Added

- Error codes `signing-refused` (OctaP did not prepare this transaction for your store) and
  `signer-unavailable` (the frame did not load or answer, as on a page that isn't one of your sign-in
  origins).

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
