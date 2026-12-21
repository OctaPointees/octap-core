# @octap/sdk

Server-side Node.js SDK for the Octap Core loyalty API: earn and redeem points, manage vouchers,
verify customers and receive webhooks. Run it on your backend only. The API key it holds must never
reach a browser; customer sign-in and signing are in `@octap/browser-sdk`.

```bash
npm install @octap/sdk
```

## Create a client

Create one client and reuse it. It calls `https://api.octap.biz`; set `baseUrl` only to reach
another Core, such as one running locally. The organization comes from the API key.

```ts
import { createOctaPointClient } from '@octap/sdk';

export const client = createOctaPointClient({
  credentials: { apiKey: process.env.OCTAP_API_KEY },
});
```

A `read` key is enough for every read. Every other call needs a `write` key. Every method takes an
optional last argument, `RequestOptions`: `{ organizationId, signal }`.

## Verifying a customer

Your frontend gets a customer token from the browser SDK's `getIdToken()` and sends it to your
backend. Check it before acting for that customer, as you would with Firebase Admin's
`verifyIdToken`:

```ts
const { suiAddress, memberId, active } = await client.verifyCustomer(token);
if (!active) {
  // Blocked, or no longer a member: reward operations for this customer will be refused.
}
```

Core signs the token for your organization when the customer signs in on OctaP's page, which
also enrolls them. An expired token, or one issued for another organization than your API key's,
throws `OctaApiError` with status 401: a customer signed in at another merchant is never signed in
here. The call needs the `read` scope and writes nothing. Keep every spend behind the customer's
signature, which only your page can make.

## Methods

| Core routes | SDK methods |
| --- | --- |
| `POST /v1/identity/verify` | `verifyCustomer(token)` |
| `POST /v1/credits/earn` | `earnPoints({ organizationEndUserId, purchaseAmount, idempotencyKey, campaignId? })` |
| `GET /v1/campaigns` | `listCampaigns({ live? })` |
| `GET /v1/campaigns/:id` | `getCampaign(campaignId)` |
| `GET /v1/membership` | `getMembership()` |
| `GET /v1/members/:id` | `getMemberProfile(memberId)`: name, email, status, level |
| `GET /v1/membership/members/:id`, `PUT .../level` | `getMemberLevel(memberId)`, `setMemberLevel(memberId, { levelId, reason? })` |
| `POST /v1/credits/redeem/reserve`, `/finalize` | `reservePosRedemption`, `finalizePosRedemption` |
| `POST /v1/credits/redeem/:id/cancel` | `cancelRedemption` |
| `POST /v1/credits/transactions/:id/reverse` | `reverseTransaction` |
| `GET /v1/credits/members/:id/balance`, `/transactions` | `getBalance`, `listTransactions(memberId, { limit, cursor, from, to })` |
| `GET /v1/credits/budget` | `getIssuanceBudget` |
| `GET /v1/license` | `getLicense` |
| `GET /v1/credits/transactions` | `listOrganizationTransactions({ type, status, memberId, campaignId, credentialId, from, to, limit, cursor })` |
| `GET /v1/credits/program` | `getProgram` |
| `GET /v1/credits/members/:id/reconciliation` | `getBalanceReconciliation` |
| `GET /v1/rewards/refund-policy`, `GET .../history` | `getVoucherRefundPolicy`, `listVoucherRefundPolicyHistory` |
| `POST/GET /v1/rewards/vouchers`, `GET/PATCH .../:id` | `createVoucher`, `listVouchers`, `getVoucher`, `updateVoucher` |
| `POST/GET /v1/rewards/voucher-batches`, `GET .../:id` | `createVouchers(items, { dryRun, name, campaignId })`, `listVoucherBatches`, `getVoucherBatch` |
| `POST .../voucher-batches/:id/activate`, `/pause`, `/resume`, `/archive` | `activateVoucherBatch`, `pauseVoucherBatch`, `resumeVoucherBatch`, `archiveVoucherBatch` |
| `POST .../vouchers/:id/claim`, `GET .../claims/:id` | `claimVoucher`, `getVoucherClaim` |
| `POST .../vouchers/:id/grant` | `grantVoucher` |
| `POST .../claims/:id/reissue` | `reissueVoucher(voucherOwnershipId, { idempotencyKey, reason })` |
| `POST .../vouchers/use`, `/use/finalize` | `prepareVoucherUse`, `finalizeVoucherUse` |
| `POST .../vouchers/use/cancel` | `cancelVoucherUse` |
| `GET .../members/:id/vouchers` | `listMemberVouchers` |
| `GET .../vouchers/:id/ledger` | `getVoucherTermsLedger` |
| `GET .../members/:id/vouchers/:ownershipId/ledger` | `getVoucherOwnershipLedger` |
| `GET /v1/webhooks/endpoints` | `listWebhookEndpoints` |
| `GET /v1/webhooks/deliveries` | `listWebhookDeliveries` |
| `GET /v1/events` | `listEvents` |

- **Finalize routes.** `finalizeVoucherClaim` is an alias for the POS finalize route. The customer's
  signature authorizes every finalize, so the merchant key isn't what permits it.
- **`getBalance` has two forms.** `getBalance(memberId)` returns the `CreditBalanceSnapshot`.
  `getBalance(programId, memberId)` returns the older `BalanceSnapshot`, with snake_case string
  fields, and answers 404 for a program outside your organization.
- **What stays in the console.** The Owner registers, disables, enables and rotates webhook
  endpoints, replays deliveries, and publishes the refund policy there, not with a key. These were
  removed from the SDK in 0.2.0; see `CHANGELOG.md`. List responses never include a webhook secret.

### Voucher CSV

`parseVoucherCsv(text, { utcOffset })` reads a CSV in the Octap voucher template, the file the
console imports, into items for `createVouchers`. It runs the console's checks: each bad row is
reported with its line and column, and left out. `VOUCHER_CSV_TEMPLATE`, `VOUCHER_CSV_TYPES`,
`VOUCHER_BENEFIT_SCHEMA` and `suggestVoucherCode` are exported too.

## On-chain evidence

Every confirmed point movement is a Sui transaction. These reads let you show customers that proof,
or check it yourself:

- `listOrganizationTransactions` is your whole organization's history, newest first. Each confirmed
  row has its `blockchainDigest` and `confirmedAt`; link the digest to a Sui explorer. With a sandbox
  key it is your sandbox history instead, whose `sandbox_…` digests are nothing on Sui.
- `getProgram` returns your earn rules as published on Sui. `policyStatus: 'MATCH'` means they are
  the rules OctaP applies.
- `getBalanceReconciliation(memberId)` compares the balance OctaP records with what the member's
  `CreditAccount` on Sui can spend. `PENDING` means something is still on its way to the chain, so ask
  again shortly. `MISMATCH` means nothing is in flight and the two differ.
- `getVoucherTermsLedger(voucherId)` returns the Sui transaction that froze a voucher's terms when it
  went live, and the object holding them. `getVoucherOwnershipLedger(memberId, ownershipId)` returns a
  member's voucher on Sui: how it was issued, its latest use and any refund. Every record carries
  `status`, `digest` and `confirmedAt`; it is `CONFIRMED` only once Sui accepted it.

## Earn

```ts
const accepted = await client.earnPoints({
  organizationEndUserId: memberId,
  purchaseAmount: 100000,
  idempotencyKey: 'purchase-order-42',
});
// At 100 bps: estimatedPoints=1000, pointsEarned=null, status=PENDING.
// Read listTransactions or consume credits.earn.confirmed for the actual point result.
```

- **Small purchases.** A purchase too small to earn a whole point is answered at once as a
  CONFIRMED earn of 0 points (live and sandbox alike), with nothing sent to the chain.
- **Earns waiting for budget.** An earn the issuance budget can't cover is accepted as
  `AWAITING_BUDGET` (`credits.earn.awaiting_budget`). It is sent once a top-up covers it, or fails with
  `BUDGET_EXHAUSTED` after 72 hours. Reversing it cancels it.
- **Failed earns.** An accepted earn that fails sends `credits.earn.failed`. Its key stays used, so
  a retry needs a new key.
- **Until the chain confirms.** History shows `pointsAmount: null` and a separate
  `estimatedPoints`. Core has no operation-status route: watch transactions, the balance,
  `getVoucherClaim` or webhooks.
- **Debiting points.** Call `reservePosRedemption`, have the customer sign the returned bytes, then
  call `finalizePosRedemption`. To ask again after the customer closed the prompt, call
  `reservePosRedemption` again with the same key: it returns the same hold to sign, never a second one.
  To give up before they sign, call `cancelRedemption` (or `cancelVoucherUse` for a voucher use): the
  points are free at once. Left alone, an unsigned hold is released after 30 minutes.

## Webhooks

Read the raw body, not parsed JSON, and pass it with the `x-octap-webhook-signature` header and your
endpoint's secret. `constructWebhookEvent` checks the signature and returns a `WebhookEvent` typed on
`type`. It throws `OctaSdkError` when the signature is missing, doesn't match, or is more than 5 minutes
old (`{ toleranceSeconds }` changes that). `verifyWebhookSignature` only checks it. The older
`x-octap-signature` header, with no timestamp, still verifies until a coming release removes it.

```ts
import { constructWebhookEvent } from '@octap/sdk';

app.post('/webhooks/octap', express.raw({ type: 'application/json' }), (req, res) => {
  const event = constructWebhookEvent(req.body.toString('utf8'), req.header('x-octap-webhook-signature'), secret);
  if (event.type === 'voucher.redeemed') deliverBenefit(event.data);
  res.sendStatus(200);
});
```

Deduplicate on `event.id`: retries and replays keep the same id. To catch up after downtime, read
`listEvents({ after })` from the last `sequence` you handled, following `nextAfter` until it is `null`.

## Errors, cancellation and retries

- **Errors.** `OctaApiError` exposes `statusCode`, `statusText`, `responseBody`, and `retryAfter`
  when Core sent that header. `OctaNetworkError` keeps the original `cause`.
  `OctaRequestAbortedError` tells a cancellation apart from a server rejection. All three extend
  `OctaSdkError`. A **402** means the license: `LICENSE_LIMIT_REACHED`, `LICENSE_FEATURE_NOT_INCLUDED`
  or `LICENSE_EXPIRED` (earns, POS reserves and paid claims); read it with `getLicense()`. Do not
  log raw bodies, tokens, signatures or API keys.
- **Cancellation.**

  ```ts
  const controller = new AbortController();
  await client.getBalance(memberId, { signal: controller.signal });
  // controller.abort() stops waiting locally; it does not roll back Core or the chain.
  ```

- **Retries.** The SDK never retries by itself.
  - Retry reads with bounded backoff, and wait `retryAfter` on a 429.
  - For an earn, a reserve, a reversal, a claim or a voucher use, retry with the same idempotency
    key and the same request. A retry returns the original result. A changed request under a used
    key is a 409.
- **Unknown outcomes.** After a timeout, a cancellation, a network failure or a 5xx, read the
  persisted state first: the request may have committed. Never switch to a new key to recover from
  an unknown outcome.
- **Finalize.** Reuse the original signature and digest, or read the existing claim or voucher.
