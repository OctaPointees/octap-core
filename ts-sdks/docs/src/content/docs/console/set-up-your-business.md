---
title: Set up your business
description: Sign in, create an organization, verify the business, and set up the loyalty program.
---

## Create an organization

1. Open the console and click **Sign in with Google**.
2. Click **Create an organization**.
3. **Step 1: Choose the type of organization**: **Individual / Household business** or **Company (registered legal entity)**.
4. **Step 2: Organization information**:
   - the organization name and slug;
   - **Website**, an https site that opens with content;
   - **Your terms of use (URL)**, on the same domain as the website;
   - **What your business does**, up to 1000 characters;
   - a household gives the owner's **CCCD number**; a company gives its **Tax ID (MST)** and clicks **Look up**. The legal name and address come from the national business register and can't be typed.
5. **Step 3: Verify your phone number**: enter a Vietnamese mobile number, click **Send code**, then type the 6-digit SMS code. One number belongs to one OctaP account.
6. **Step 4: Your name**, as written on your CCCD.
7. **Review and finish**, tick **I agree to the OctaP Terms**, and click **Create organization**.

The organization exists at once, as **Not verified**, and opens only its verification page until it is verified. One account holds at most 5 organizations, counting those waiting for approval.

## Verify the business

Open the organization and click **Verify organization**.

**Household business**: verified by its owner.

1. **Step 1: Whose identity**: confirm the CCCD number and tick **I am the owner of this business, and the CCCD is mine.**
2. **Step 2: Both sides of the CCCD**: clear photos of the front and back, 8 MB or less each.
3. **Step 3: Camera check**: click **Start camera check** and do the actions it asks, such as turning your head or smiling.

**Company**: verified by one of its legal representatives, with their own account, in two steps.

1. **Your identity**: type your own CCCD number, tick **The CCCD is mine.**, then the CCCD photos and the camera check, as above.
2. **Business registration certificate**: upload it (PDF or photo, up to 10 MB) and click **Send the certificate**. Nothing is typed: OctaP reads it, checks that its tax ID is this company's and that it lists you as a legal representative, with your CCCD. If it does, the company is verified at once. If it names you without your 12-digit CCCD (an older certificate with a 9-digit CMND), an OctaP admin checks it by hand: this uses no try. A private enterprise is verified by its owner.

The check asks for your consent first; you can withdraw it later on the same page. If your identity was verified before, a new household of yours is verified at once, and a company goes straight to its certificate.

Each organization has 5 tries. A certificate that doesn't match counts as one, with its reason:

| Reason | What to do |
| --- | --- |
| The certificate could not be read | Upload a sharp, complete copy: the PDF from the national business register, or a straight photo of every page in good light. |
| The tax ID is not this company's | Upload the certificate of the company you registered, or correct the organization's tax ID. |
| It does not list you as a legal representative | If a legal representative authorized you, see below. |

## If a legal representative authorized you

OctaP verifies a company automatically only for a legal representative its certificate lists. If you act for the company under an authorization letter, send the papers on the verification page and an OctaP admin checks them by hand:

1. Verify your own identity first (step 1 above): the letter must name you and your CCCD.
2. On the verification page, click **I’m not a legal representative: one authorized me**.
3. Upload, each as a PDF or a clear photo (up to 10 MB):
   - the **business registration certificate**;
   - the **authorization letter**, signed by a legal representative the certificate lists (with the company seal if the company uses one). It authorizes you to register and manage the company’s OctaP account (“đăng ký và quản trị tài khoản OctaP”), names you and your CCCD, is dated within the last 12 months, and says the representative agrees that OctaP processes their details and CCCD;
   - the **front** and the **back** of that legal representative’s CCCD.

   Then type that representative’s name and CCCD number as on their card, and click **Send for review**. The [letter template](/templates/octap-giay-uy-quyen-letter-of-authorization.docx) (Word, Vietnamese and English) says all of this; your own letter works too.
4. The organization is **In review** until OctaP decides, and you are notified. If OctaP accepts the papers, the company is verified. If not, the page shows why: send corrected papers the same way. Sending papers uses none of your 5 tries.

When the 5 tries are used up, email your CCCD, and for a company the business registration certificate, with the organization ID to the address the page shows.

## Results

| Status | Meaning |
| --- | --- |
| **Not verified** | Not verified yet. A failed try shows the reason, what to do, and the tries left. With none left, OctaP decides by hand from the papers you email. Rejected authorization papers show the reason here. |
| In review | OctaP checks it by hand: an authorized person’s papers, a certificate without your CCCD, or the checks passed but another OctaP account already holds this tax ID or CCCD. |
| **Verified** | Ready to use. You are the Owner. |
| Not accepted | OctaP rejected it. This is final. |

Once verified, the organization gets a free trial license. See [Plan and billing](/console/billing/).

## First steps

The dashboard shows a checklist:

1. **Set your points rules** in **Loyalty program**. OctaP reviews them once. See [Program and budget](/console/program-and-budget/).
2. **Create an API key** for your server. See [Connect your systems](/console/connect-your-systems/).
3. Add your store's site to **Customer sign-in** so customers can join. See [Members](/console/members/#customer-sign-in).
4. **Choose a plan** before the trial ends.
