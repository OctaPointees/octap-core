---
title: Plan and billing
description: Plans, what a license limits, usage notices, buying or renewing by bank transfer, and what happens when a license expires.
---

**Who can do this:** Owner and Business Developer read **Plan & Billing**. Only the Owner buys or renews.

## Plans

The plans are **Trial**, **Starter**, **Growth** and **Enterprise**. A new organization gets a free trial once it is verified: 14 days with voucher batches, webhooks and sandbox keys. **Starter** adds every other feature, the **Assistant** included, and **Growth** has the same features with higher limits. Enterprise is sold only to a verified company. [octap.biz/plans](https://octap.biz/plans), **Plan & Billing** and the checkout show each plan's price, limits and features.

A license limits:

| Limit | What counts | At the limit |
| --- | --- | --- |
| **Transactions** | Earns, POS reserves and paid voucher claims accepted this license month | New ones stop at 110% |
| **Members** | Active members who aren't blocked | New ones are refused |
| **API keys** | Active keys, sandbox ones too | New ones are refused |
| **Team members** | The Owner and Business Developers | New ones are refused |
| **AI tokens** | Tokens the **Assistant** used this license month, questions and answers | New questions wait for the next license month; the one under way finishes |

And it includes features: **Voucher batches**, **Voucher approval**, **Webhooks**, **MCP apps**, **Assistant**, **Sandbox keys** and **Membership levels**. Without a feature, what exists keeps working and new uses are refused. **Sandbox keys** is the exception: without it, every call with a sandbox key is refused, and the console's sandbox earn and redeem stop. The sandbox balances and history can still be read and reset. Sandbox keys still count towards **API keys**, so revoke the ones you no longer need. A license month runs from the license's start date, not the calendar month.

## Usage and notices

**Usage** shows this license month's figures against each limit, and **Time left**. The Owner gets a notification at 80% and at 100% of a limit, and before the license ends: 30, 7 and 1 day ahead.

The Owner also sees **Assistant usage** for the last 30 days. The AI token limit counts the same tokens per license month.

## Buy or renew

1. Click **Choose a plan**, **Renew** or **Change plan**.
2. Pick the plan and how long you want it for, then click **Create payment**.
3. Scan the VietQR code with any Vietnamese banking app, or type the amount and the transfer **Content** exactly, with nothing else. Pay within 24 hours. The amount to transfer is the one on the payment, which can be less than the plan's listed price.

The page updates once the transfer arrives. Sent too little? Send the rest with the same content within 24 hours. Sent too much? The license still starts, and OctaP refunds the difference.

- A **Renewal** starts after your current license and any renewal already bought. No days are lost.
- An **Upgrade** starts as soon as the transfer arrives; the unused time on your current plan becomes extra days of the new one.

One payment waits at a time: a new one cancels the earlier one, so don't pay its QR code. **Payments** lists every order with its transfer content. Nothing renews automatically.

## When a license ends

For 7 days after the end date, nothing is refused. Renew within that grace period.

After it, the license is **Expired**: new earns, POS reserves and paid voucher claims are refused. Members keep their points and vouchers, and everything else keeps working: reversals, free claims, vouchers members already hold, and the console.
