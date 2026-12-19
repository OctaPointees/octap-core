---
title: The console at a glance
description: What the OctaP console is for, every screen in its sidebar, and what the Owner and a Business Developer can do on each.
---

The OctaP console is where a business runs its loyalty program: points rules and budget, members, vouchers, campaigns, and the API keys its own systems use. Sign in with Google at the console, then pick an organization.

## The screens

The sidebar is the same for everyone. **Team** is hidden for a Business Developer.

| Group | Screen | What it's for |
| --- | --- | --- |
| | **Dashboard** | What needs attention. The Owner sees the program; a Business Developer sees the integration. |
| | **Assistant** | Ask about your program in a chat. See [Use the console Assistant](/business/use-the-console-assistant/). |
| **Run program** | **Loyalty program** | Your points rules and budget. Open before the program is live: an Owner sets it up here. |
| | **Insights** | Is the program working: points earned and redeemed, active members, voucher use. |
| | **Members** | Everyone enrolled, their points, vouchers and level. |
| | **Membership levels** | Levels such as Silver and Gold, and how members move between them. |
| | **Transactions** | Every points change, live or sandbox. A row opens its trace. |
| | **Vouchers** | Offers members exchange points for, take free, or get from you. Imports and **Voucher settings** (approval, refund policy) live here too. |
| | **Campaigns** | Time-boxed promotions: extra points, a group of vouchers, or both. |
| **Build** | **API keys** | Keys your server uses to call OctaP. |
| | **Webhooks** | Where OctaP sends events, and how sending went. |
| | **Customer sign-in** | The sites customers sign in from, and what a new customer is asked. |
| | **Request log** | Every call made with your API keys, kept 30 days. |
| | **MCP apps** | AI apps such as Claude that act as you in OctaP. |
| **Organization** | **Team** | People who can open the organization, and invitations. |
| | **Notifications** | What needs you, and what happened. The bell in the top bar opens it too. |
| | **Audit** | **Action history** and **Sealed records**. |
| | **Plan & Billing** | Your license, this month's usage, and payments. |
| | **Settings** | The organization's name and address, its legal information (from verification, read-only), and closing it. |

Before the program is live, only the Dashboard, Loyalty program, Notifications, Team, Plan & Billing and Settings open. **Exports** holds large files you asked for. The search box in the top bar finds pages and members, or traces a key.

## Who can do what

There are two roles: **Owner** (one per organization) and **Business Developer** (invited by the Owner). The Owner can do everything a Business Developer can.

| Screen | Business Developer | Owner only |
| --- | --- | --- |
| Dashboard, Insights, Transactions, Request log | Open and read | |
| Members | Search, open a member, try a sandbox earn | Block or unblock, set a level by hand, edit metadata, export members |
| Vouchers | Create drafts, import files, activate (or submit when approval is on), archive an import | Approve or reject, pause or resume, edit stock and limits, give to a member |
| Campaigns | Create a draft, add vouchers to it | Activate, pause, resume, end, archive |
| API keys | Sandbox keys, and live read-only keys | Live keys with write access |
| Webhooks | See deliveries, send a test, resend failed | Add, edit, turn on or off, new secret |
| MCP apps | **My apps**, **Set up** | **People**, **Activity**, **Settings** |
| Team | Can't open | Invite, suspend, restore, hand over ownership |
| Audit | Action history of API keys, webhooks and sandbox | All of it, sealed days, Google Drive copy, downloads |
| Settings | Change **Customer sign-in**; read the rest | Everything else |
| Plan & Billing | Read the license and usage | Buy or renew |
| Exports | Transactions, voucher claims | Members, audit log |

Some changes also need a code from your sign-in email. See [Team and security](/console/team-and-security/#the-email-code).
