---
title: Use OctaP from your AI app
description: Connect Claude, Cursor or VS Code to your OctaP organization, ask questions in plain language, use the built-in slash commands, and control MCP access as an Owner.
---

OctaP has an MCP server at `https://mcp.octap.biz/mcp`. An AI app that supports MCP, such as Claude, Cursor or VS Code, can connect to it. Then you can ask about your loyalty program in plain language, and ask for everyday changes, without opening the dashboard.

- *"How many points does Lan have, and which vouchers does she hold?"*
- *"Which vouchers are waiting for my approval?"*
- *"How did the program do this week compared with last week?"*
- *"Create a 10% voucher for December, 500 uses, 200 points each."*

You sign in with the Google account you use on the OctaP dashboard. The AI app acts as you, in one organization, with your role there (Owner or Business Developer), for one hour. It sees only what you can see in the dashboard.

## Connect your app

Pick your app. Each one opens a Google sign-in page the first time you use OctaP. If you belong to several organizations, the page asks which one.

### Claude Code

Run this once in a terminal:

```sh
claude mcp add --transport http octap https://mcp.octap.biz/mcp
```

Start `claude`, type `/mcp`, choose **octap**, then **Authenticate**.

### claude.ai and Claude Desktop

1. Open **Settings → Connectors**.
2. Choose **Add custom connector**.
3. Name it `OctaP` and paste the URL `https://mcp.octap.biz/mcp`.
4. Choose **Connect** and sign in.

In a chat, open the tools menu and make sure OctaP is turned on.

### Cursor

Add this to `~/.cursor/mcp.json`, or to `.cursor/mcp.json` in a project:

```json
{
  "mcpServers": {
    "octap": { "url": "https://mcp.octap.biz/mcp" }
  }
}
```

Open **Settings → MCP** and choose **Login** next to octap.

### VS Code (GitHub Copilot)

Add this to `.vscode/mcp.json` in your project:

```json
{
  "servers": {
    "octap": { "type": "http", "url": "https://mcp.octap.biz/mcp" }
  }
}
```

Choose **Start** above the server in that file, then sign in when VS Code asks.

The OctaP dashboard has the same commands with a copy button: **Account menu → Connected MCP apps → Set up**.

## Allow changes, or only reads

On the sign-in page, a box **Also allow it to make changes** is unticked by default.

- **Unticked:** the app can only read.
- **Ticked:** the app can also prepare changes, such as creating a voucher or replaying a webhook. Every change is shown to you first. Nothing happens until you confirm it in the chat.

The app never earns, redeems or reverses points, and never sees an API key secret or a webhook secret. Every change is in the audit log under your name.

To change your answer, sign in again.

## Slash commands

OctaP gives your app ready-made instructions, called prompts. Most apps show them as slash commands:

- **Claude Code:** type `/mcp__octap__` and pick one, for example `/mcp__octap__check_budget`.
- **claude.ai and Claude Desktop:** open the **+** menu, then OctaP.
- **Cursor and VS Code:** type `/` in the chat.

| Command | Who | What it does |
| --- | --- | --- |
| `find_customer` | Everyone | Finds a customer by name, email, phone or POS id, and sums up their status |
| `summarize_member` | Everyone | A member's balance, recent points activity and vouchers |
| `check_member_transactions` | Everyone | Pending or failed points transactions of a member |
| `program_summary` | Everyone | How the program did over the last days, compared with the period before |
| `draft_voucher` | Everyone, with changes allowed | Turns a sentence into a draft voucher, and asks you before creating it |
| `review_api_keys` | Everyone | Unused, old or write-scoped API keys |
| `check_webhooks` | Everyone | Failed webhook deliveries, grouped by endpoint, with the likely cause |
| `debug_integration` | Everyone | Failing API calls grouped by cause, with the likely fix |
| `integrate_sdk` | Everyone | Checks your integration step by step and says what is missing |
| `review_pending_vouchers` | Owner | Vouchers waiting for your approval, and what to check first |
| `decide_pending_vouchers` | Owner, with changes allowed | Approve or reject each waiting voucher, one at a time |
| `check_budget` | Owner | The points budget left, and whether to top up |
| `review_console_access` | Owner | Active and suspended staff, and pending invitations |

You don't need a command: you can always just ask. The full list of tools is in [MCP tools and prompts](/mcp/tools-and-prompts/).

## For Owners: control MCP for your organization

Open **Account menu → Connected MCP apps** in the dashboard.

| Tab | What you can do |
| --- | --- |
| **My apps** | Your own connections, in every organization. Sign one out, or all of them. |
| **Team** | Everyone's connections in this organization. Sign out anyone's. |
| **Activity** | Every tool call: when, who, which app, which tool, and the result. Filter by person, tool or result. A summary shows calls per day, the failure rate and the most used tools. |
| **Settings** | Turn MCP off for the organization, or allow reads only. |

- **MCP off:** every connection to the organization is signed out at once, and nobody can sign in until you turn it back on.
- **Reads only:** every connection loses the right to make changes on its next request, even one that was allowed to. Turning changes back on gives it back to those connections. Sign-ins made while reads only was on stay read-only.

Both settings are in the audit log. The dashboard assistant is part of OctaP itself, so these settings don't apply to it.

## When something goes wrong

| What you see | Why | What to do |
| --- | --- | --- |
| *"MCP is turned off for this organization"* | An Owner turned MCP off. | Ask an Owner to turn it on in **Connected MCP apps → Settings**. |
| *"This MCP connection is read-only"* | You didn't tick **Also allow it to make changes**, or an Owner allowed reads only. | Sign in again and tick the box. If it still fails, ask an Owner. |
| The app asks you to sign in again | A connection lasts one hour. Or you, or an Owner, signed it out. | Sign in again. |
| *"This Google account is not an Owner or Developer of any active organization"* | The account isn't on the team of an active organization. | Use the account you sign in to the dashboard with, or ask an Owner to invite you. |
| A tool says it found nothing | The id doesn't exist, or belongs to another organization. | Check you are connected to the right organization. |

Developers who want to run the server themselves, or use an API key over stdio, can read [Connect an MCP host](/mcp/connect-an-mcp-host/).
