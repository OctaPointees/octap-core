---
title: Frontend quickstart
description: Add Google sign-in to your website and prove the customer to your backend.
---

Add sign-in the way you would add Firebase Auth. You never handle OAuth nonces, ephemeral keys, zero-knowledge proofs or Enoki.

You need your organization ID, and your site's origin added to your organization's sign-in origins in the console (`https://shop.example`, plus `http://localhost:3000` while developing). There is no Google client to set up: customers sign in on OctaP's own page.

## 1. Create the auth object

```ts title="auth.ts"
import { createOctapAuth } from '@octap/browser-sdk';

export const auth = createOctapAuth({ organizationId: 'your-organization-id' });
```

The organization ID isn't secret. The API key stays on your server. Set `apiBaseUrl` only to reach a Core other than `https://api.octap.biz`, such as one running locally.

## 2. Show the button

```html
<div id="sign-in"></div>
```

```ts
auth.renderSignInButton(document.getElementById('sign-in'), {
  onError: (error) => showMessage(error.message),
});
```

The button opens OctaP's sign-in window, where the customer signs in with Google. Signing in also enrolls the customer in your organization. The button renders nothing while a customer is signed in, and returns when they sign out or their session expires.

To use your own button, call `auth.signIn()` from its click handler. Browsers block a window opened any other way.

## 3. React to the signed-in customer

```ts
auth.onAuthStateChanged((user) => {
  if (user) {
    // { endUserId, memberId, suiAddress }
    showAccount(user.memberId);
  } else {
    showSignedOut();
  }
});
```

The listener also runs once on load, after a reload restores the session. `auth.currentUser` gives the same value at any time.

## 4. Call your backend

Send the customer token to your backend, and [verify it there](/guides/verify-a-customer/). It is valid for your organization only. Never trust a member ID your frontend sends on its own.

```ts
const response = await fetch('/api/balance', {
  method: 'POST',
  headers: { authorization: `Bearer ${await auth.getIdToken()}` },
});
```

Balance, history and voucher calls need your API key, so they run on your backend through `@octap/sdk`. The Browser SDK does not make them.

## 5. Sign out

```ts
await auth.signOut();
```

## Next steps

- [Claim a paid voucher](/guides/claim-a-paid-voucher/), where the customer signs on this device
- [OctapAuth reference](/reference/browser/octap-auth/), including where the session is stored and what that risks
