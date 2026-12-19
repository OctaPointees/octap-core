---
title: Vouchers
description: Create and import vouchers, approve and publish them, pause them, give them to members, and set the refund policy.
---

**Who can do this:** Owner and Business Developer create and import. Only the Owner approves, pauses, resumes, edits stock and gives vouchers to members.

## Create a voucher

1. Open **Vouchers** and click **New voucher**.
2. **How will members get it?**: **Exchange for points**, **Gift from you**, or **Free while stock lasts**.
3. Pick a **Voucher type**: **Percent off**, **Amount off**, **Free item**, **Buy X get Y**, **Free delivery**, **Special price** or **Custom**.
4. Fill in the **Title**, **Code** (unique, printed on every member's serial), the offer, **Points to exchange**, the dates and **Stock and limits**. Optionally pick a **Campaign**; a voucher joins a campaign only when it is created.
5. Click **Save draft**, then **Activate**, or **Submit** when approval is on.

Drafts stay hidden from members until they go live.

## Import from a file

1. Click **Import CSV**, then **Download the template (Excel)**.
2. Fill it in and save it as CSV UTF-8: up to 1 MB and 100 vouchers per file.
3. Choose the file and click **Check file**. Each row shows as **New**, **Already saved**, **Needs attention** or **Will bring back an archived draft**.
4. Click **Create** to save the rows as drafts in one batch, then **Open the batch**.
5. Check the drafts, then click **Activate all**, or **Submit batch for approval**.

**Import history** lists every batch. To drop one, open it and click **Archive**: its drafts are frozen, and there is no undo. Live vouchers stay live; use **Pause all** to stop claims. Importing the same codes again brings archived drafts back.

## Approval

**Who can do this:** the Owner. Your plan must include **Voucher approval**.

In **Vouchers › Voucher settings**, turn on **Vouchers need the Owner's approval to go live**. Then a Business Developer's or an API key's voucher waits as **Awaiting approval**. The Owner clicks **Approve**, or **Reject** with a reason that the submitter sees. The Owner's own vouchers never wait.

## Publish and pause

**Activate** starts **Publishing**; the voucher goes **Live** once it is verified. A full batch takes a few minutes. From then on the offer is **Locked**: only **Edit stock and limits** works. For a different offer, click **Duplicate**.

**Pause** stops new claims; copies members already hold stay usable. **Resume** opens claims again.

The **Stage** column shows: Draft, Rejected, Publish failed, Awaiting approval, Publishing, Scheduled, Live, Paused, Claims closed, Sold out, Expired, Archived.

## Date rules

- The start can't be in the past.
- Members need at least 24 hours to use it: a voucher with less than 24 hours left can't be activated, claimed or given.
- **Each member's voucher can be used** **Until the closing date**, or **For a number of days after they get it**, never past the closing date.

## Give to a member

**Who can do this:** the Owner.

1. Open the voucher, go to **Copies** and click **Give to a member**.
2. Search by name, email or phone, add a **Reason** and click **Give**.

The voucher must be live, with stock left. The member must have signed in, not be blocked, and be under the per-member limit. A gift is never reversed.

## Refunds and reissue

**Who can do this:** the Owner sets the policy in **Vouchers › Voucher settings › Refund policy**: which copies can be refunded (**Unused**, **Expired**, **Already used**), **Return to stock**, and the **Refund window**. Click **Review and publish** and give a reason. Each version applies to vouchers activated after it; the default refunds unused copies only, with no time limit.

Refunds aren't made in the console. Your server refunds a paid claim, or reissues a used copy as a new one, with a read-and-write API key. A copy is refunded or reissued, never both. Free claims and gifts are never reversed. See [Manage vouchers](/guides/manage-vouchers/).

Each copy shows its status under **Copies**: Pending signature, Issuing, Ready, Used, Expired or Cancelled (a refunded unused copy).
