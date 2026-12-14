---
title: Transactions and proof
description: Read every points change, open its trace, check that it is verified, and use the sandbox.
---

## Transactions

**Transactions** lists every points change for your members, from any source. Records are kept for good and sealed daily.

| Type | What happened |
| --- | --- |
| **Earned** | Points given for a purchase. A campaign or level can add extra points. |
| **Redeemed** | Points spent at checkout or on a voucher. |
| **Reversed** | Points undone by your server, such as for a cancelled order or a voucher refund. |
| **Expired** | Points past their expiry date. |
| **Adjusted**, **Transferred** | Other corrections and moves. |

Each row is **Pending**, **Confirmed** or **Failed**. Filter by type, status and range, or by one member, campaign or API key. **Export CSV** downloads the list.

Click a row to open its trace: the steps behind it, the API call that started it (or who did it in the console), and the webhooks sent. The search box in the top bar traces a request ID, transaction ID, serial or order too.

**Who can do this:** Owner and Business Developer.

## Verified

A confirmed transaction shows **Verified**. Click it to open its proof:

- **Is it proven**: **Verified. No one can change it now.**, and whether the customer or OctaP signed it.
- **Check it yourself**: the Sui transaction, to open on a public explorer.
- **Open the sealed day**: the day it was sealed in (Owner only). See [Records and audit](/console/records-and-audit/).
- **See the full trace**.

Voucher copies show the same badge: **Verified: the member received this voucher**, or **Verified: the member used this voucher**.

## Sandbox

Switch **Transactions** from **Live** to **Sandbox** to see what your sandbox API keys and the console's test buttons did. Sandbox points are separate test data: nothing there reaches a member's real balance or your webhooks, and none of it is verified. A sandbox row opens the member.

To try it, open a member and, under **Sandbox**, enter a **Purchase amount** and click **Try a sandbox earn**. To spend those points, enter **Points to redeem** and a **Discount** and click **Try a sandbox redeem**: the redemption is settled at once, since there is no customer device to sign it. Both use your newest sandbox write key, so create one first under **API keys**. Your plan must include **Sandbox keys**; without it the buttons are locked, but the sandbox balance and history can still be read and reset.

To clear it, click **Reset sandbox**. Every sandbox balance and transaction is deleted, for every member. Live points are not touched, and the reset is recorded in **Action history**.

**Who can do this:** Owner and Business Developer.
