---
title: Members
description: Find a member, block or unblock them, run membership levels, choose how customers sign in, and what members see in their portal.
---

A customer becomes a member the first time they sign in from your site. Your staff are on **Team**, not here.

## Find a member

1. Open **Members**.
2. Type a name, email or phone in **Search members**, or filter by **Level**.
3. Click a member to open **Member details**: **Points available**, pending points, **Level**, **Points history**, **Vouchers**, phone and the details they gave at sign-up.

**Who can do this:** Owner and Business Developer. The Owner also edits **Metadata**, the extra fields your systems keep on a member, and can **Export CSV** of all members.

Reversals aren't made here: your server makes them through the API. See [Earn and reverse points](/guides/earn-and-reverse-points/).

## Block or unblock a member

**Who can do this:** the Owner, with the [email code](/console/team-and-security/#the-email-code).

1. Open the member and set **Member status** to **Blocked**.
2. Click **Block member**.

A blocked member can't earn or redeem points, or claim or use vouchers. Their points are kept. To unblock, set **Member status** back to **Active**.

## Membership levels

**Who can do this:** the Owner, with the email code. A Business Developer can read them. Your plan must include **Membership levels**.

1. Go to **Settings › Membership**.
2. Under **Who runs the levels**, pick **Off**, **OctaP runs the levels**, or **Your own code** (your server sends each member's level).
3. Add up to 20 levels, lowest first, each with a **Target** and optional extra points (1x to 10x), or **Start from a template**.
4. Choose **How members move up**: **Points earned**, **Money spent**, **Number of purchases** or **By hand**.
5. Choose **How members move down**: **Never** or **Every 12 months**.
6. Click **Review and save** to see how many members each level would have, then save.

A level's extra points add to a campaign's, up to 10x. To set one member's level by hand, open the member and click **Change level**; **Let the rules decide** hands them back.

## Customer sign-in

**Who can do this:** Owner and Business Developer, with the email code.

Go to **Settings › Customer sign-in**.

- **Sign-in origins**: the sites customers may sign in from, such as `https://shop.example`. Address only, no path; up to 20 sites. With none, nobody can join.
- **Details to ask new customers**: besides name and phone, what the sign-in page asks a customer new to your store: date of birth, gender, address, occupation, monthly income, marital status, and consent to offers by email, SMS or Zalo. Each is optional for the customer. What they fill in shows on their member page and in the members export.

Send offers only on a channel the member ticked; their member page shows which, and since when.

## The member portal

Members see their points, history and vouchers from every OctaP shop at **me.octap.biz**. There they can also stop sharing their phone number with a shop and turn offers on or off per channel.
