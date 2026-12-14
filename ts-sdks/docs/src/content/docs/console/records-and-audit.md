---
title: Records and audit
description: Read the Action history, check sealed days, keep your own copy in Google Drive, and download exports.
---

## Action history

**Audit › Action history** shows who did what: your team, your API keys, AI apps and OctaP. Filter by **Who**, **Action**, **Item** and dates. Click **View history** on a voucher, key or endpoint to see only its actions.

**Who can do this:** the Owner reads every action and can **Export CSV**. A Business Developer sees only changes to API keys, webhooks and the sandbox.

## Sealed days

**Who can do this:** the Owner.

Each day closes at midnight UTC and is sealed shortly after: its transactions, voucher records and actions. If anything changes afterwards, a check shows it. **Audit › Sealed records** lists every day as **Sealed**, **No activity**, **Waiting to be sealed** or **Changed after sealing**.

OctaP checks each sealed day again once a day. Open a day to see what was sealed, OctaP's last check, and **Run OctaP's check**.

To check without OctaP, give your auditor **Download for auditor** for one day, or **Download full history** for every day. They run OctaP's open-source checker, with no OctaP account. See [Verify a sealed day](/guides/verify-a-sealed-day/).

## Keep your own copy in Google Drive

**Who can do this:** the Owner.

1. On **Audit › Sealed records**, click **Connect Google Drive**.
2. Allow OctaP to save files to your Drive.
3. Choose where to save: a folder in your Drive, or your company's **shared drive** so the records belong to the company, not to one person. Or click **Save to My Drive**.

Each sealed day is saved within minutes into an "OctaP records" folder there. OctaP sees only that folder, nothing else in your Drive. **Change folder** saves every day again into a new place; the old folder stays as it is. The copy is yours: OctaP can't change it, and anyone can check it against the seal. **Open folder** opens it. **Disconnect** stops new days; what is saved stays. If saving stops, click **Reconnect**, or **Choose folder** when the folder was deleted.

If your company uses Google Workspace, its admin may need to allow OctaP before you can save to a shared drive.

## Exports

**Transactions** and, for the Owner, **Members** and **Action history** have **Export CSV**; **Vouchers** has **Export claims**. An export needs the [email code](/console/team-and-security/#the-email-code). The daily program report (points earned and redeemed each day) has no button: the Owner or a Business Developer gets it as a CSV through [Claude](/business/use-octap-with-claude/) (`export_csv`).

A file over 100,000 rows is prepared in **Exports** instead and kept for a day. Click **Download** when it shows **Ready**.

The Request log keeps calls for 30 days and MCP Activity for 365 days. Transactions, voucher copies and Action history are kept for good.
