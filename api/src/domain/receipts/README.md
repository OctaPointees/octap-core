# Public receipts

The page a customer or a business shares to show one voucher or one points change, opened with no
sign-in. It answers "what happened, and who approved it", and gives the page what it needs to check
the chain itself.

- `GET /v1/public/receipts/vouchers/:serialCode`: a customer's voucher by its serial
  (`<CODE>-<16 hex>`), which the customer already holds and the chain never sees.
- `GET /v1/public/receipts/transactions/:token`: one points change by a signed link,
  `<transactionId>.<signature>` (`receipt-links.ts`, HMAC-SHA256 under `RECEIPT_LINK_KEY`).

## Rules

- **Never by digest or bare UUID.** A redemption's and a voucher's on-chain references carry their
  ids, so a lookup by id or digest would let anyone reading the chain open receipts, and tie a
  customer's address to a business.
- **Nothing personal.** No name, email, phone, member id, external member id, order reference,
  purchase amount or merchant metadata. Only the business's name and logo, the voucher's face and
  status, points, times, ledger records and the chain objects, which are public on Sui already.
- **Who signed, truthfully.** A redemption, a voucher claim and a voucher use only the customer's
  key can sign (`credit_account` checks the sender is the account's beneficiary): `CUSTOMER`. An
  earn, a grant, a take-back and a cancellation OctaP's issuer key records for the business:
  `OCTAP_FOR_BUSINESS`. An expiry nobody signs.
- **Verified business** stays `false` until the business identity check (KYB) reports it.
- **Limits.** The per-IP public rate limit, plus a lockout after `RECEIPT_MISSES_ALLOWED` lookups that
  match nothing within `RECEIPT_MISS_WINDOW_SECONDS`. Both fail closed when Redis is down.
- Without `RECEIPT_LINK_KEY`, transaction receipts answer 503; voucher receipts still work.
