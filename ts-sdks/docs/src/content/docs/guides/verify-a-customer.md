---
title: Verify a customer
description: Check on your backend who a request from your website really belongs to.
---

Your website sends the customer's token, and your backend checks it, like `verifyIdToken` in Firebase Admin. Do this before acting for a customer, and never trust a member ID your frontend sends.

## On your website

```ts
const response = await fetch('/api/balance', {
  method: 'POST',
  headers: { authorization: `Bearer ${await auth.getIdToken()}` },
});
```

## On your server

```ts
const token = request.headers.authorization?.replace(/^Bearer /, '') ?? '';
const { memberId, active, suiAddress } = await client.verifyCustomer(token);

if (!memberId || !active) {
  // Blocked, or no longer a member: reward operations for this customer will be refused.
} else {
  const balance = await client.getBalance(memberId);
}
```

The call needs the `read` scope and writes nothing. An invalid or expired token, or one issued for another organization than your API key's, throws `OctaApiError` with status 401.

## What the check proves

It proves who the customer is, signed in at your website. OctaP signs the token for your organization when the customer signs in on OctaP's page, so a token a customer showed to another merchant is refused here, and yours is refused there. Google's own token never reaches your website or your backend.

Use it to decide whose data to show and whose account to act on. Anything that spends points still needs the customer's signature, and the SDK enforces that.

## Token expiry

The customer token lasts up to an hour. When `getIdToken` finds it has expired, the customer is signed out, your `onAuthStateChanged` listener receives `null`, and the sign-in button returns.
