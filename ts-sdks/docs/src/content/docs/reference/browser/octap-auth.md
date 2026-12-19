---
title: OctapAuth
description: The Browser SDK's sign-in, session and signing API.
---

## createOctapAuth

```ts
import { createOctapAuth } from '@octap/browser-sdk';

const auth = createOctapAuth(options);
```

`new OctapAuth(options)` does the same thing.

| Option | Type | Description |
| --- | --- | --- |
| `organizationId` | `string` | **Required.** Customers enroll in this organization. |
| `apiBaseUrl` | `string` | Core API URL. Defaults to `https://api.octap.biz`. |
| `persistence` | `'session' \| 'memory'` | Where the session is kept. Defaults to `'session'`. |
| `timeoutMs` | `number` | Request timeout. Defaults to 35 seconds. Finalize waits 90 seconds. |
| `fetch` | `typeof fetch` | Replaces the global `fetch`. |

A stored session is tied to the organization and the API URL, so changing either doesn't restore it.

## currentUser

The signed-in customer, available straight after a reload. `null` once the session expires.

```ts
auth.currentUser: OctapUser | null
```

| Field | Type | Description |
| --- | --- | --- |
| `endUserId` | `string` | |
| `memberId` | `string` | Their `organizationEndUserId` in your organization |
| `suiAddress` | `string` | |

## onAuthStateChanged

Calls the listener with the current customer soon after subscribing, then on every change. Returns a function that unsubscribes.

```ts
auth.onAuthStateChanged(listener: (user: OctapUser | null) => void): () => void
```

## signIn

Opens OctaP's sign-in window and resolves with the customer once they have signed in with Google. Signing in the first time enrolls them in your organization. Call it from a click handler, or the browser blocks the window. A call while the window is open returns the same sign-in.

```ts
auth.signIn(options?: { signal?: AbortSignal }): Promise<OctapUser>
```

Your page's origin must be in your organization's sign-in origins, set in the console. OctaP refuses to send a sign-in to any other page, and `signIn` then fails with `api-error` and status 403. If your site sends `Cross-Origin-Opener-Policy: same-origin`, use `same-origin-allow-popups` instead, or the window can't report back.

A new customer, with no phone number and no membership at any business, also verifies a phone number in that window, with a code by SMS, before `signIn` resolves. A customer who already verified a number and joins your business for the first time is asked once, in the same window, whether to share it with you; either answer signs them in. Without their consent, your console shows no number for them. The window has 10 minutes in all.

## renderSignInButton

Renders a button that calls `signIn()`. It renders nothing while a customer is signed in, and returns after they sign out or their session expires.

```ts
auth.renderSignInButton(element: HTMLElement, options?: RenderOptions): void
```

| Option | Type | Description |
| --- | --- | --- |
| `onError` | `(error: OctapAuthError) => void` | Sign-in failures, which happen outside any call you could await |
| `label` | `string` | The button's text. Defaults to "Sign in with Google". |
| `className` | `string` | A class for the button, to style it like your page |

## getIdToken

Returns the customer token for your backend to [verify](/guides/verify-a-customer/). OctaP signed it for your organization only, and it lasts up to an hour. If it has expired, the customer is signed out, and this throws `token-expired`.

```ts
auth.getIdToken(): Promise<string>
```

## signAndFinalize

Signs a `RESERVED` claim and finalizes it. The voucher isn't owned until this resolves. Never retries.

```ts
auth.signAndFinalize(claim: SignableClaim, options?: RequestOptions): Promise<FinalizedClaim>
```

`claim` needs `status`, `digest` and `transactionBytes`, which `claimVoucher` on your backend returns. `options` takes `signal` and `timeoutMs`.

Every failure except a rate limit becomes `outcome-unknown`, because a failed response doesn't prove the transaction didn't land. A rate limit is the one failure that proves nothing was attempted, so it comes through as `api-error` with status 429.


## signAndFinalizeVoucherUse

Signs the customer's use of a voucher and finalizes it. Show the customer what they are using first: this signature is the only thing that can mark their voucher used.

```ts
auth.signAndFinalizeVoucherUse(use: SignableVoucherUse, options?: RequestOptions): Promise<FinalizedVoucherUse>
```

`use` is what `prepareVoucherUse` returned on your server. Like `signAndFinalize`, it never retries, and it reports `outcome-unknown` when the result isn't known yet. It fails with `invalid-claim` when there is nothing to sign.

## signTransaction

Returns the zkLogin signature over base64 transaction bytes, and sends nothing. Refuses bytes whose sender isn't the signed-in customer. Before it signs, OctaP shows the customer, over your page, what the transaction does (the points it spends, the voucher it buys or uses) and waits for them to confirm; if they cancel it rejects with `signing-declined` and nothing is signed. Call it, and the `signAndFinalize` methods, only from what the customer just did, such as their click on your button. Close a native `<dialog>` opened with `showModal()` first: it sits above OctaP's confirmation and makes it unclickable. A cancelled reserve's points return within 30 minutes. For a sandbox reservation (made with an `octap_test_` key) it answers `'sandbox'` at once: there is no transaction to sign, and only a sandbox digest accepts it.

```ts
auth.signTransaction(transactionBytes: string): Promise<string>
```

## sendPhoneCode

Sends a code by SMS to a number the signed-in customer wants to add, or change theirs to. `consent` must be `true`: the customer agreed, on your page, to share the number with you. That consent is for your business only; other businesses the customer shared their old number with see the new one, and the rest see none.

```ts
auth.sendPhoneCode(input: { phoneNumber: string; consent: boolean }, options?: RequestOptions): Promise<SentPhoneCode>
```

Vietnamese mobile numbers only for now, such as `0912 345 678`. Returns `phoneNumber` as OctaP keeps it (`+84…`), `expiresAt` and `resendAfter`. Fails with `api-error` and status 409 for a number another customer has, and 429 when another code can't be sent yet.

## confirmPhone

Confirms the number with the code `sendPhoneCode` sent. The new number replaces the customer's old one.

```ts
auth.confirmPhone(input: { phoneNumber: string; code: string }, options?: RequestOptions): Promise<CustomerPhone>
```

Returns `phoneNumber` and `phoneVerifiedAt`. Fails with `api-error` and status 400 for a wrong or expired code.

## signOut

Ends the session on this page and abandons any sign-in still running. The button returns.

```ts
auth.signOut(): Promise<void>
```

## Session security

The session holds the ephemeral signing key, the proof and the customer token until they expire or sign-out. Google's token is never in it.

| `persistence` | Survives a reload | Risk |
| --- | --- | --- |
| `'session'` | Yes, in this tab | Any script on your page can read `sessionStorage` |
| `'memory'` | No, a reload signs the customer out | Lower exposure, with the key kept only in memory |

An XSS flaw on a page using `'session'` lets an attacker sign as this customer until the session expires. Use a strict Content Security Policy, and avoid third-party scripts on these pages. The private key is never sent anywhere: only its public half reaches OctaP.
