---
title: Troubleshooting
description: Common console messages, what causes them, and how to fix them.
---

Each row is what you see, why, and what to do.

## Getting started

| You see | Why | Fix |
| --- | --- | --- |
| "Created, not verified yet. Open it to verify it and start using it." | The organization isn't verified, so only its verification page opens. | Click **Verify organization**. See [Set up your business](/console/set-up-your-business/#verify-the-business). |
| "That try did not pass" | The check found a problem, such as "No face was found in the camera photos." | Follow the fix shown under the reason, then try again. After the last try, OctaP reviews it by hand. |
| "The CCCD does not belong to the company's legal representative, so the company can't be verified automatically." | A company is verified only by the representative its certificate names. | The representative verifies with their own account. OctaP reviews this one by hand. |
| "You already have 5 of 5 organizations…" | The account holds its limit, counting those waiting for approval. | Ask OctaP to archive one you no longer use, or to raise your limit. |
| "This invitation is for another account" | You're signed in with a different Google account. | Sign in with the Google account the invitation was sent to. |
| "This invitation is no longer available" | It expired, was revoked, or was used. | Ask the Owner to **Resend** it. |

## Program and members

| You see | Why | Fix |
| --- | --- | --- |
| "No loyalty program yet. The Owner sets it up in Settings." | The points rules aren't live. | The Owner sets them in **Settings › Loyalty program**. See [Program and budget](/console/program-and-budget/). |
| "At most N points fit under the cap. Raise the cap first." | A top-up can't take the budget past the cap. | Click **Raise cap**, then top up. |
| "No sites yet, so customers can't sign in." | **Sign-in origins** is empty. | Add your store's site in **Settings › Customer sign-in**. |
| "… hasn't signed in yet, so they can't receive vouchers." | The member never signed in from your site. | Ask them to sign in once, then give the voucher again. |

## Vouchers and campaigns

| You see | Why | Fix |
| --- | --- | --- |
| "Members need at least 24 hours to use it: pick a later closing date" | Less than 24 hours of use would be left. | Move the closing date later. |
| "Approval is now required in this organization. Submit the voucher for approval instead." | The Owner turned approval on while you worked. | Click **Submit**. |
| "It can't start in the past." | The campaign's start is before now. | Pick a start from now on. |

## Access and security

| You see | Why | Fix |
| --- | --- | --- |
| "Enter the code from your email" | The change affects customers. See [the email code](/console/team-and-security/#the-email-code). | Type the 6 digits from your sign-in email. |
| "That code is wrong or has expired. Check it, or send a new code." | The code was mistyped, used, or too old. | Click **Send a new code**. |
| "Only the Owner can create a live key with write access." | A Business Developer can't create that key. | Create a sandbox key, or ask the Owner. |
| "You can't view this section" | The page or part is the Owner's. | Ask the Owner. See [who can do what](/console/overview/#who-can-do-what). |
| "Live updates were refused for this organization. Your role may have changed." | Your access changed. | Reload the page. |

## Plan and billing

| You see | Why | Fix |
| --- | --- | --- |
| "… isn't in your plan." | The license lacks that feature. | The Owner clicks **See plans** and changes plan. |
| "… have reached your plan's limit. New ones are refused." | Members, API keys or team members are at the limit. | Revoke unused keys, or change plan. |
| "This month's transactions are over your plan's limit (N%). New ones stop at 110%." | Transactions passed the monthly limit. | Change plan, or wait for the next license month. |
| "Your … license has expired. New earns and paid voucher claims are refused" | The 7-day grace period is over. | The Owner clicks **Renew**. See [Plan and billing](/console/billing/). |
| "This payment expired" | It wasn't paid within 24 hours. | Click **Create a new payment**. If you already sent the money, don't pay again: it is matched to your organization. |

## Integration

| You see | Why | Fix |
| --- | --- | --- |
| "Turned off by OctaP after 72 hours of failed deliveries." | Your endpoint kept failing. | Fix your server, then the Owner clicks **Turn on**. |
| "OctaP no longer has this call. Calls are kept 30 days." | The Request log keeps calls for 30 days. | Look in **Transactions** or **Action history**, which are kept for good. |
