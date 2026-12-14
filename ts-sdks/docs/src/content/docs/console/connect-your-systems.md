---
title: Connect your systems
description: API keys, webhooks, the Request log, MCP apps and the Assistant, from the console side.
---

## API keys

1. Open **API keys** and click **Create key**.
2. Enter a **Key name**, pick the **Environment** (**Live** or **Sandbox**) and the **Access** (**Read only** or **Read and write**). The environment can't change later.
3. Click **Create key** and enter the [email code](/console/team-and-security/#the-email-code).
4. Copy the key, tick **I've stored this key somewhere safe**, and close. It is shown only once.

Keep keys on your server, never in a browser or mobile app. A sandbox key's points are separate test data, and a sandbox key needs **Sandbox keys** in your plan. **Rename** changes only the label; **Revoke** stops the key on its next request and can't be undone. **View calls** opens its calls in the Request log.

**Who can do this:** a Business Developer creates sandbox keys and live read-only keys, and manages only those. Only the Owner creates live keys with write access.

Scopes and code: [API keys and scopes](/concepts/api-keys-and-scopes/), [Backend quickstart](/get-started/backend-quickstart/).

## Webhooks

**Who can do this:** the Owner adds and edits endpoints. A Business Developer reads deliveries, sends tests and resends failed deliveries. Your plan must include **Webhooks**.

1. Open **Webhooks** and click **Add endpoint**.
2. Enter the **Endpoint URL**, choose **Events** (all, or **Only the events I choose**), then enter the email code.

Each endpoint has **Deliveries**, **Send test** and **Edit**, and under more actions **Resend failed**, **New secret** (email code) and **Turn off**. OctaP turns an endpoint off after 72 hours of failed deliveries; fix your server, then click **Turn on**. Receiving and checking events: [Receive webhooks](/guides/receive-webhooks/).

## Request log

**Request log** shows every call your servers made with your API keys, live and sandbox, kept 30 days: calls over time, errors, the busiest endpoints and keys. Filter by route, status, method, environment or key. Open a call and click **Trace this call** to follow what it did.

**Who can do this:** Owner and Business Developer.

## MCP apps and the Assistant

**MCP apps** lists AI apps, such as Claude, Cursor or VS Code, that act as you in OctaP. Each app acts as you, in one organization, for up to an hour.

| Tab | Who | What |
| --- | --- | --- |
| **My apps** | Everyone | Your connected apps; **Sign out** one or all. |
| **Set up** | Everyone | How to connect an app. |
| **People** | Owner | Everyone's connections. |
| **Activity** | Owner | Every request AI apps made, kept 365 days. |
| **Settings** | Owner | **Allow AI apps**, and **Allow changes** (off makes every connection read only). |

AI apps never move real points: points move only in the sandbox. Changes that need the email code can't be made through an AI app. Your plan must include **MCP apps** and, for the chat inside the console, **Assistant**.

- [Use OctaP with Claude](/business/use-octap-with-claude/)
- [Use the console Assistant](/business/use-the-console-assistant/)
- [Connect an MCP host](/mcp/connect-an-mcp-host/)
