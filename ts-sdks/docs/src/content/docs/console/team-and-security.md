---
title: Team and security
description: Invite Business Developers and Owners, suspend them, hand over ownership, the email code, notifications, and what happens if OctaP suspends the organization.
---

## Invite a Business Developer or an Owner

**Who can do this:** an Owner.

1. Open **Team** and click **Invite**.
2. Enter the **Email** of the Google account they sign in with, choose **Business Developer** or **Owner**, and click **Send invitation**.
3. For an Owner, enter the email code. Inviting a Business Developer needs none.

OctaP emails them a link. It works once, for that Google account, until it expires; you can also copy it and send it yourself. Under **Pending invitations**, **Resend** emails a new link (the earlier one stops working) and **Revoke** cancels it.

A Business Developer builds the integration: API keys, webhook tests, voucher drafts, and reading members. An Owner joins with every Owner right, as if you had invited a Business Developer and clicked **Make Owner**. See [who can do what](/console/overview/#who-can-do-what). Your plan limits how many team members you can have.

## Suspend or restore access

On **Team**, click **Suspend** next to a Business Developer. They can't open the organization until you click **Restore**, which needs the email code.

## Hand over ownership

Click **Make Owner** next to a Business Developer, give a reason, and click **Send for review**. A System admin reviews it. Once approved, they become the Owner and you become a Business Developer.

## The email code

Some changes ask for a 6-digit code sent to your sign-in email. One code covers all of these changes in that organization for 30 minutes:

- reversing a transaction;
- setting up the loyalty program (any Owner may, each with their own code);
- changing the budget cap;
- closing the organization;
- inviting an Owner, or changing a teammate's role;
- giving a suspended staff member access again, or suspending an Owner;
- asking to change the founder.

Changes that reduce exposure don't ask: suspending a Business Developer, revoking a key, pausing a campaign, turning a webhook off.

An AI app can't make any change on this list. Nor can it make these, which the console makes with no code: blocking or unblocking a member, setting a member's level by hand or removing it, fixing a member's dispute, changing the membership levels, changing what the sign-in page asks customers, ending, archiving or editing an approved campaign, adding a webhook endpoint or changing its secret, changing which sites may host the sign-in popup, creating an API key and inviting someone. Make them in the console.

## Notifications

Click the bell in the top bar, or **View all notifications**. **Needs action** lists what still needs someone, oldest first; each leaves once resolved. Filter by **Vouchers**, **Credits**, **Billing**, **Program**, **Requests**, **Webhooks** or **Announcements**, and click **Mark all as read**.

A Business Developer gets no billing, program or request notifications.

## If OctaP suspends the organization

OctaP can suspend an organization, usually with 7 days' notice and at most 30. It suspends at once only for suspected fraud, a security incident or a legal request. The Owner gets an email, and the whole team a notification.

**Before the date**, a banner says **OctaP will suspend this organization on** the date. Everything works as usual until then.

**Once suspended:**

- the organization shows as **Suspended** in your organizations, and its pages don't open;
- your API keys stop working, so customers can't earn or redeem with you;
- customers keep their points and vouchers and see your shop as paused. OctaP doesn't tell them; what to tell them is up to you;
- points expire on their usual dates, no sooner.

If you think it is a mistake, write to the address the banner shows. After OctaP reinstates the organization, your API keys work again.
