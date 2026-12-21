# @octap/browser-sdk

Customer sign-in and transaction signing for a merchant's website, added the way you would add
Firebase Auth. You never handle OAuth nonces, ephemeral keys, ZK proofs or Enoki.

This package holds no merchant credential. Balance, history, voucher lists and claims need your API
key, so they stay on your backend through `@octap/sdk`.

```bash
npm install @octap/browser-sdk
```

## Sign a customer in

```ts
import { createOctapAuth } from '@octap/browser-sdk';

const auth = createOctapAuth({ organizationId });

auth.onAuthStateChanged((user) => {
  // { endUserId, memberId, suiAddress } or null. Also called once on load, after a reload restores.
});

auth.renderSignInButton(document.getElementById('sign-in'), {
  onError: (error) => showMessage(error.message),
});
```

The customer signs in with Google on OctaP's own page, in a popup. Signing in also enrolls them in
your organization. Google's token never reaches your page or your backend: your page gets the
customer and a customer token for your backend. The customer's signing key stays in a hidden frame
on OctaP's origin, never in your page.

Before the first sign-in, add your site's origin (`https://shop.example`, and `http://localhost:3000`
while developing) to your organization's sign-in origins in the console. OctaP refuses to deliver a
sign-in to any other page, and OctaP's signing frame loads on no other page. A website can be the
sign-in origin of one organization only; local addresses such as `http://localhost:3000` are
exempt, so every developer can use them. There is no Google client ID to configure.

If your site sends a Content Security Policy, allow OctaP's API in `frame-src` (for example
`frame-src https://api.octap.biz`), or signing fails with `signer-unavailable`.

To use your own button, call `auth.signIn()` from its click handler: browsers block a popup opened
any other way. The rendered button shows nothing while a customer is signed in, and returns after
they sign out or their session expires. `apiBaseUrl` defaults to `https://api.octap.biz`; set it only
for a Core running elsewhere, such as locally.

## Prove the customer to your backend

Send the customer token to your backend, and check it there with `verifyCustomer` from `@octap/sdk`.
Never trust a member ID your frontend sends on its own. The token is valid for your organization
only and lasts up to an hour: when `getIdToken` finds it expired, the customer is signed out, so
listeners get `null` and the button returns.

```ts
const response = await fetch('/api/claim', {
  method: 'POST',
  headers: { authorization: `Bearer ${await auth.getIdToken()}` },
  body: JSON.stringify({ voucherId }),
});
```

## Phone number

A new customer verifies a phone number on OctaP's sign-in page, with a code by SMS, before sign-in
finishes. Customers who joined before that aren't asked. A signed-in customer adds a number, or
changes theirs, from your page:

```ts
await auth.sendPhoneCode({ phoneNumber: '0912 345 678', consent: true }); // the customer agreed to share it
await auth.confirmPhone({ phoneNumber: '0912 345 678', code: '123456' });
```

The new number replaces the old one. Vietnamese mobile numbers only for now, kept as `+84…`. A
number another customer has fails with status 409; a wrong or expired code with 400.

## Claim a paid voucher

Your backend calls `claimVoucher` and returns the result. The customer's device then signs it:

```ts
const claim = await response.json();
if (claim.status === 'RESERVED') {
  await auth.signAndFinalize(claim);
}
```

Follow these rules, whatever your interface looks like:

- A RESERVED voucher is not owned yet. Show it as pending until finalize succeeds.
- `signAndFinalize` never retries by itself. On `outcome-unknown`, the transaction may have failed
  or may still land. Read the claim from your backend, or claim again with the **same** idempotency
  key. `status` and `body` carry what the server answered, if anything.
- Use a new idempotency key only after the claim is CANCELLED.

## Use a voucher

Your backend calls `prepareVoucherUse` from `@octap/sdk` and returns the result. Show the customer
which voucher they are using, then have their device sign it:

```ts
const use = await response.json();
const used = await auth.signAndFinalizeVoucherUse(use);
// used.status is REDEEMED; deliver the benefit on the voucher.redeemed webhook.
```

The signature is the only thing that can mark a customer's voucher used: your API key cannot.
`signAndFinalizeVoucherUse` never retries by itself. On `outcome-unknown`, read the voucher from your
backend before you try again.

## Points and a voucher at one Pay

At Pay, have your backend reserve the points (`reservePosRedemption`) and prepare the voucher use, then ask
the customer once. OctaP shows both, and your order, in one box; its Confirm signs both:

```ts
const [pointsSig, voucherSig] = await auth.signTransactions(
  [redemption.transactionBytes, use.transactionBytes],
  { order: { currency: 'VND', subtotal: 898000, total: 708200 } },
);
await fetch(`/api/orders/${id}/redeem/finalize`, { method: 'POST', body: JSON.stringify({ digest: redemption.digest, signature: pointsSig }) });
await auth.finalizeVoucherUse(use, voucherSig);
// then take the payment
```

They are still two transactions: one can land while the other fails, so finalize and check each.
`order` is yours: the box shows it under your store's name, and it is never signed.

## Lower-level signing

`auth.signTransaction(transactionBytes)` is the lower-level call: it returns the zkLogin signature
and sends nothing. It refuses bytes whose sender is not the signed-in customer. For a sandbox
reservation (your server used an `octap_test_` key) there is nothing to sign: it answers `'sandbox'`,
which finalizes only a sandbox digest.

## Errors

Every failure is an `OctapAuthError` with a `code`. API errors also have `status` and `body`.

| Code                   | Meaning                                                 | What to do                       |
| ---------------------- | ------------------------------------------------------- | -------------------------------- |
| `sign-in-canceled`     | The customer closed the sign-in window                  | Nothing; the button still works  |
| `popup-blocked`        | The browser blocked the sign-in window                  | Call `signIn()` from a click     |
| `provider-unavailable` | The SDK ran outside a browser                           | Sign in from the browser         |
| `not-signed-in`        | No customer is signed in                                | Show the button                  |
| `session-expired`      | The signing session passed `maxEpoch`                   | Ask them to sign in again        |
| `token-expired`        | The customer token expired (after up to an hour)        | Ask them to sign in again        |
| `wrong-account`        | The transaction belongs to a different customer         | Ask them to use that account     |
| `invalid-claim`        | The claim has nothing to sign, or its bytes are invalid | Check the claim's status         |
| `outcome-unknown`      | Finalize may have reached the chain                     | Read the claim; do not re-create |
| `api-error`            | OctaP answered with an error                            | See `status` and `message`       |
| `network-error`        | OctaP could not be reached                              | Retry later                      |
| `timeout`              | The request took too long                               | Retry later                      |
| `aborted`              | Your `AbortSignal` fired                                | Nothing                          |
| `invalid-response`     | OctaP's response could not be read                      | Report it                        |
| `signing-refused`      | OctaP did not prepare this transaction for your store   | Sign only what your backend got  |
| `signing-declined`     | The customer cancelled in OctaP's confirmation          | Let them try again               |
| `signing-timed-out`    | The customer didn't answer OctaP's confirmation in time | Let them try again               |
| `signer-unavailable`   | OctaP's signing frame did not load or answer            | Check sign-in origins and CSP    |

A sign-in that OctaP refuses, such as from an origin that is not in your sign-in origins, is an
`api-error` with the status and message OctaP's page showed.

## Security

The customer's signing key never enters your page. It is made in a hidden frame on OctaP's origin,
as a browser key that cannot be exported, and kept there until sign-out or the end of the session
(at most about a day). The frame signs only a transaction OctaP built and pays for, for your
organization, that waits for this customer's signature: a key made on your site can't be used at
another store, and another store's site can't use the key made on yours.

Your page keeps the customer, the proof for the key and the customer token until they expire or
sign-out.

- By default these are in `sessionStorage`, so they survive a reload in this tab. Any script on your
  page can read them, so an XSS flaw exposes the customer token until it expires, and lets an
  attacker ask the frame to sign what your own backend prepared. Use a strict Content Security
  Policy, and avoid third-party scripts on these pages.
- Pass `persistence: 'memory'` to keep them out of browser storage. A reload then signs the customer
  out.
- The private key is never sent anywhere, not even to OctaP's servers.

## Why sign-in happens on OctaP's page

Every customer's wallet address comes from OctaP's one Google client, so all merchants share it.
Signing in on OctaP's page keeps Google's token there: what your backend gets is a token OctaP signed
for your organization alone. A token a customer showed another merchant is refused here, and yours
is refused there. If your site sends `Cross-Origin-Opener-Policy: same-origin`, use
`same-origin-allow-popups`, or the sign-in window cannot report back.

## Local example

See [the browser auth example](https://github.com/OctaPointees/octap-core/tree/dev/ts-sdks/examples/browser-auth)
in the octap-core repository for a runnable page.
