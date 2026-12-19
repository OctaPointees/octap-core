---
title: Claim a paid voucher
description: Exchange a customer's points for a voucher, across your server and their device.
---

This flow uses both SDKs. Your server reserves the voucher, the customer signs on their device, and the chain debits the points.

| Step | Where | What happens |
| --- | --- | --- |
| 1. Reserve | Your server | Holds the points and one unit of stock. The voucher is `RESERVED`. |
| 2. Sign and finalize | Customer's browser | The customer signs, and the transaction goes to the chain. |
| 3. Confirm | Your server | Read the claim until it is `AVAILABLE`. |
| 4. Use | Server, then browser | You ask, and the customer signs. No points move here. |

## 1. Reserve on your server

Verify the customer first, and derive the key from something stable. A retry with this key resumes the same claim.

```ts title="POST /api/claim"
const { memberId, active } = await client.verifyCustomer(idToken);
if (!memberId || !active) throw new Forbidden();

const claim = await client.claimVoucher(voucherId, {
  organizationEndUserId: memberId,
  idempotencyKey: `claim-${memberId}-${voucherId}`,
});

return claim;
```

A paid claim returns `status: 'RESERVED'`, `pointsDeducted: 0`, `digest` and `transactionBytes`. A free voucher also returns `RESERVED`, but with nothing to sign: OctaP records it on-chain, then `voucher.granted` tells you it is `AVAILABLE`.

## 2. Sign and finalize in the browser

```ts
const claim = await (await fetch('/api/claim', { method: 'POST', headers })).json();

if (claim.status === 'RESERVED') {
  try {
    await auth.signAndFinalize(claim);
  } catch (error) {
    if (error.code === 'signing-declined') {
      // The customer cancelled in OctaP's confirmation. Nothing was spent; let them try again.
    } else if (error.code === 'outcome-unknown') {
      // It may have failed, or may still land. Read the claim. Don't start a new one.
    }
  }
}
```

The private signing key never leaves the device. Before it signs, OctaP shows the customer the voucher and the points it costs, and waits for them to confirm: your page doesn't need its own confirmation step. `signAndFinalize` never retries, and it refuses anything but a `RESERVED` claim with bytes.

If you need the signature without sending it, use `auth.signTransaction(claim.transactionBytes)`, then call `finalizeVoucherClaim` on your server with the signature and digest.

## 3. Confirm on your server

```ts
const claim = await client.getVoucherClaim(ownershipId);

switch (claim.status) {
  case 'AVAILABLE': // Owned. Show the voucher.
  case 'RESERVED':  // Not owned yet. Show it as pending, and read again later.
  case 'CANCELLED': // Failed or abandoned. Points and stock were released. A new key is safe now.
}
```

Check that the claim's `organizationEndUserId` is the verified member before you return it. Your API key can read every member's claims, and a claim holds its serial code.

## 4. Use the voucher

Using a voucher takes the customer's signature. Your API key can only ask, so nobody can use a voucher without its holder.

```ts title="Your server"
const use = await client.prepareVoucherUse({
  serialCode: claim.serialCode,
  idempotencyKey: `use-${order.id}`,
});
return use;
```

```ts title="Customer's browser"
await auth.signAndFinalizeVoucherUse(use);
```

Deliver the benefit when the `voucher.redeemed` webhook arrives. A retry with the same key resumes the same use. If the customer doesn't sign, prepare again with a new key, which replaces the unsigned use. A use nobody signs ends after 30 minutes and leaves the voucher `AVAILABLE`. While a use is in progress, the voucher can't be refunded.

To use several of the customer's vouchers on one order, send `serialCodes` (up to 5) and your `orderReference`. They sign once, and the chain marks all of them used or none:

```ts title="Your server"
const use = await client.prepareVoucherUse({
  serialCodes: order.voucherSerials,
  idempotencyKey: `use-${order.id}`,
  orderReference: order.id,
});
```

```ts title="Customer's browser"
const { vouchers } = await auth.signAndFinalizeVoucherUse<FinalizedVoucherUses>(use);
```

Each voucher still sends its own `voucher.redeemed`, with the same digest and `orderReference`. Whether vouchers combine, and the total discount, are your rules: OctaP only makes sure each one is the customer's and usable.

## Rules for your interface

Whatever your interface looks like, follow these:

- A `RESERVED` voucher isn't owned. Show it as pending until it is `AVAILABLE`.
- Never retry automatically after an unknown outcome.
- Resume with the same key. Use a new key only after `CANCELLED`.
- An unsigned claim is released after 30 minutes, which returns its points and stock.

How many claims of one voucher a member can hold is the voucher's `perMemberLimit` (no limit when `null`). Used and expired vouchers count toward it, even when refunded later; cancelled ones, including an unused one that was refunded, don't. A claim past it is a 409; retrying the same key never counts twice.
