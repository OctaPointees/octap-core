# disputes

Members' disputes about their points or vouchers (role gaps, Hiếu 2026-12-21). The member files one on
the member portal; the shop's Owner and Business Developers answer it in the console.

- `disputes.service.ts`: filing (`readFiling` checks the fields each kind takes), the member's list,
  the console inbox and its actions.
- `#infra/db/repositories/disputes.repository.ts`: the `member_disputes` rows, `closeDispute` and
  `closeCreditedDisputes`.

## Kinds and their fixes

| Kind | Filed from | Fix |
| --- | --- | --- |
| `NOT_CREDITED` | A form: order number, purchase date (not after today in Vietnam), amount | The store re-sends the earn, or the Owner earns for the order (`credit`) |
| `RETURNED` | A confirmed spend or paid claim | The Owner reverses it (`reverse`) |
| `VOUCHER_BROKEN` | A used voucher | The Owner reissues it (`reissue`) |
| `NOT_ME` | A confirmed spend or claim, or a used voucher | `reverse` or `reissue` |

A line already given back can't be filed: a spend or claim with a reversal that didn't fail, or a used
voucher with a replacement copy (a reissue, or OctaP's own after activity it didn't prepare, T-L2).

## Rules

- One open dispute per line, voucher copy, or member and order number: partial unique indexes decide a
  race. At most `MEMBER_DISPUTE_OPEN_LIMIT` (5) open per member at one shop, counted under the
  membership's row lock. A rejected one can be filed again. No deadline, no escalation.
- The Owner and Business Developers read the inbox (`GET .../disputes?status=OPEN|CLOSED`), reject one
  with a reason from `DISPUTE_REJECT_REASONS` (`OTHER` needs a note) and mark one `HANDLED` for a fix
  made outside OctaP.
- `reverse`, `reissue` and `credit` give the member something, so they are the Owner's, with a code from
  their email (`EMAIL_CODE_CHANGES`), through the same services as `POST .../transactions/:id/reverse`,
  `POST /v1/rewards/claims/:id/reissue` and `POST /v1/credits/earn`, with the same rules. Never MCP.
- `credit` is an ordinary earn for the dispute's order number: the current rate, levels, campaigns,
  budget, and one earn per order (409 `ORDER_ALREADY_EARNED` when the store already earned). The dispute
  stays open with the earn as `resultTransactionId`; `confirmEarnOnChain` closes every open
  `NOT_CREDITED` dispute of that member for that order as `CREDITED`, in its own transaction, whoever
  sent the earn. A failed earn leaves the dispute open.
- `reverse` and `reissue` close the dispute once their service accepted the fix.
- The member sees the status and, when rejected, only a reason in `DISPUTE_REJECT_REASONS_SHOWN`;
  `SUSPECTED_FRAUD` and `OTHER` read as one plain sentence, and notes stay the shop's. No email.
- Events: `member.dispute.opened` (the store may re-send a missed earn) and `member.dispute.resolved`,
  both webhooks. Filing is audited as the member; console actions through their event; an earn's
  confirmation as SYSTEM.
