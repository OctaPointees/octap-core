---
title: Errors
description: The error codes the Browser SDK reports, and what to do about each one.
---

Every failure is an `OctapAuthError` with a `code`. API errors also have `status` and `body`.

```ts
import { OctapAuthError } from '@octap/browser-sdk';

try {
  await auth.signAndFinalize(claim);
} catch (error) {
  if (error instanceof OctapAuthError && error.code === 'outcome-unknown') {
    await refreshClaimFromBackend();
  }
}
```

`signIn()` rejects with these. With `renderSignInButton`, sign-in failures reach you through its `onError` option.

| Code | Meaning | What to do |
| --- | --- | --- |
| `sign-in-canceled` | The customer closed the sign-in window | Nothing. The button still works. |
| `popup-blocked` | The browser blocked the sign-in window | Call `signIn()` from a click handler |
| `provider-unavailable` | The SDK ran outside a browser | Sign in from the browser |
| `not-signed-in` | No customer is signed in | Show the button |
| `session-expired` | The signing session passed `maxEpoch` | Ask them to sign in again |
| `token-expired` | The customer token expired, after up to an hour | Ask them to sign in again |
| `wrong-account` | The transaction belongs to a different customer | Ask them to use that account |
| `invalid-claim` | The claim has nothing to sign, or its bytes are invalid | Check the claim's status |
| `signing-timed-out` | The customer didn't answer OctaP's confirmation within 5 minutes. Nothing was signed | Let them try again. |
| `signing-declined` | The customer cancelled in OctaP's confirmation. Nothing was signed or spent | Let them try again. The reserved points return within 30 minutes. |
| `outcome-unknown` | Finalize may have reached the chain | Read the claim. Don't re-create it. |
| `api-error` | OctaP answered with an error, or refused the sign-in (403: your origin isn't a sign-in origin) | See `status` and `message` |
| `network-error` | OctaP couldn't be reached | Retry later |
| `timeout` | The request took too long | Retry later |
| `aborted` | Your `AbortSignal` fired | Nothing |
| `invalid-response` | OctaP's response couldn't be read | Report it |

:::note
`sign-in-canceled` fires about a second after the sign-in window closes without a result.
:::
