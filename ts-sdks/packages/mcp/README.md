# @octap/mcp

Model Context Protocol (MCP) server for Octap Core loyalty points, transactions, and vouchers. Read-only by
default; over `serve-http`, a signed-in user can also allow changes (vouchers, batches, campaigns, members,
API keys, settings, webhooks), each one confirmed first.

It translates MCP tool calls from LLM hosts into authorized REST calls via `@octap/sdk`. It never touches PostgreSQL directly, does not hold Sui private keys, and enforces tenant boundaries through the Core API credential.

## Scope & Security Boundary

> [!IMPORTANT]
> **Audience & Credential Scope:**
> This server runs with an organization-scoped API key (`OCTAP_API_KEY`, or the key saved by `octap-mcp setup`). In the standalone CLI runner (`octap-mcp`), the LLM can query any member belonging to that organization by providing their `memberId`.
>
> This default setup is intended for **merchant operators, business development (BD), and support agents**.
>
> If you are embedding this adapter into an **end-user / customer-facing assistant** (such as a loyalty chat widget for customers), **do NOT** expose the CLI directly with a shared organization key. Instead, use the programmatic factory `createServer()`:
>
> 1. Pass a `resolveMemberId(context)` callback that maps the validated request's `http.authInfo` to a member ID. It automatically omits `memberId` from the tool parameters exposed to the LLM. Return `undefined` when validated auth info is absent or cannot be mapped; the request fails closed without calling Core. Never treat the MCP session ID as authentication.
> 2. Pass `tools: ['get_member_balance', ...]` to restrict available tools to only safe end-user operations.
> 3. Pass `project` to redact any fields before returning data to the model.

## Configuration

The server needs two settings. It takes each one from an environment variable first, and otherwise from a saved config file.

| Setting | Env var         | Description                                                                                           |
| ------- | --------------- | ----------------------------------------------------------------------------------------------------- |
| API URL | `OCTAP_API_URL` | Base URL of the Octap Core REST API, e.g. `http://127.0.0.1:3000` for a local dev server. No default. |
| API key | `OCTAP_API_KEY` | Organization API credential with `read` scope.                                                        |

If neither source provides a value, the server refuses to start and prints which setting is missing.

### Save the settings once with `octap-mcp setup`

An MCP host talks to this server over stdio, and stdout carries the JSON-RPC stream, so the server can't ask you for anything itself. Run setup once in a normal terminal, outside the host:

```bash
npx -y @octap/mcp setup
# or, from a checkout after building: node ts-sdks/packages/mcp/dist/cli.js setup
```

It asks for the API URL (press Enter to accept the default shown, `http://127.0.0.1:3000` the first time) and the API key (input hidden; when a key is already saved, Enter keeps it). Run it again whenever you want to point at a different server.

**Where the key is stored:** `~/.octap/mcp.json` (on Windows `%USERPROFILE%\.octap\mcp.json`). The file is plain JSON, written with owner-only permissions (`0600`) on macOS/Linux; on Windows it is protected by your user profile's permissions. Set `OCTAP_MCP_CONFIG_PATH` to use another location. `octap-mcp setup --path` prints the location in use.

**Revoking local access:** `octap-mcp setup --clear` (or deleting the file). The next time the host starts the server, it exits with `OCTAP_API_KEY is required` and no tools are available. This only removes the local copy; revoke the key itself in the Octap Console if it may have leaked.

## Installation & Launch

### Configure your MCP Host (e.g. Claude Desktop, Cursor, Antigravity)

After `octap-mcp setup`, the host entry needs no env vars:

```json
{
  "mcpServers": {
    "octap": {
      "command": "npx",
      "args": ["-y", "@octap/mcp"]
    }
  }
}
```

From a local checkout, build it first (`npm install && npm run build` at the repository root) and use `"command": "node"`, `"args": ["<path-to-octap-core>/ts-sdks/packages/mcp/dist/cli.js"]` instead.

You can still pass the settings through the host instead of the file, or override just one of them (env vars win per setting):

```json
"env": {
  "OCTAP_API_URL": "http://127.0.0.1:3000",
  "OCTAP_API_KEY": "your_test_organization_api_key"
}
```

On startup the server logs to stderr which URL it is using and whether each setting came from the environment or the config file.

> [!WARNING]
> **Do not use `npm run` in host launch commands:**
> Tools like `npm run dev` or `npm run start` write lifecycle banners to `stdout`. Because MCP uses `stdout` for JSON-RPC messages, any extraneous console output will corrupt the protocol stream and cause the MCP client to disconnect. Launch the compiled script directly with `node`, or use `npx -y @octap/mcp`.

## Remote server with console sign-in (`serve-http`)

Instead of an API key, people can sign in with the Google account they use on the OctaP Console.
Each sign-in is bound to one organization and the user's persona there, and lasts one hour. Tools
are read-only unless the user allows changes at sign-in ([write tools](#write-tools-serve-http-only-when-the-user-allows-changes)),
and Core refuses the token once the user's access changes. Core records every tool call (who, which
tool, and the outcome, never the arguments or results) for the organization's Owner to read; this
server names the call on each request it makes to Core, which Core requires.

**Staging** runs one at `https://mcp.octap.biz/mcp`, signing in through `https://api.octap.biz`
(testnet; `infra/README.md`). Anyone with a console account there connects with:

```bash
claude mcp add --transport http octap https://mcp.octap.biz/mcp
```

To run your own:

```bash
OCTAP_API_URL=https://api.octap.example OCTAP_MCP_PUBLIC_URL=https://mcp.octap.example OCTAP_MCP_PORT=4100 npx -y @octap/mcp serve-http
```

Point the host at `<OCTAP_MCP_PUBLIC_URL>/mcp` as a remote (Streamable HTTP) server. It discovers
Core's sign-in from the 401 challenge, registers itself, and opens the sign-in page in a browser.
Core must have `MCP_OAUTH_ISSUER_URL` and `MCP_OAUTH_SIGNING_KEY` set, and its origin must be an
authorized JavaScript origin of the console's Google client.

Locally: run Core on `http://localhost:3000` with `MCP_OAUTH_ISSUER_URL=http://localhost:3000`, then
`OCTAP_API_URL=http://localhost:3000 octap-mcp serve-http` and connect MCP Inspector to
`http://localhost:4100/mcp`.

**Links to the console.** With `OCTAP_CONSOLE_URL` set to the Business console (`https://dash.octap.biz`
on staging, `http://localhost:4000` locally), every successful answer carries a `consoleLinks` field: each
member, voucher, batch and campaign it names (up to 10), then the console page the read comes from (Members,
Vouchers, Request log, Webhooks…), as `{ label, url }`. Links use the organization id
(`/organizations/<id>/members?open=<memberId>`); the console moves them to the organization's slug. The field
is in the structured content only, declared on each output schema: Claude Code gives the model the structured
content, while a host that draws MCP Apps gives it to the OctaP card and gives its model the text, which has no
links to repeat under the card. A record is linked when the answer names it; a bare id inside a list (a
transaction's `memberId`) is not. The dashboard assistant gets none: it runs inside the console. Unset, there
are no links and no card; contacts are hidden either way.

## Programmatic Usage

For applications that embed MCP within their own server or session lifecycle:

```typescript
import { createServer, type CoreClientLike } from '@octap/mcp';
import type { ServerContext, Transport } from '@modelcontextprotocol/server';

type AuthenticatedSessions = {
  getMemberId(
    authInfo: NonNullable<ServerContext['http']>['authInfo'],
  ): string | undefined | Promise<string | undefined>;
};

export function createCustomerMcpServer(authenticatedSessions: AuthenticatedSessions, client?: CoreClientLike) {
  return createServer({
    ...(client ? { client } : {}),
    tools: ['get_member_balance', 'list_member_transactions'],
    resolveMemberId: ({ http }) => (http?.authInfo ? authenticatedSessions.getMemberId(http.authInfo) : undefined),
    project: (toolName, data) => data,
  });
}

export async function connectCustomerMcp(authenticatedSessions: AuthenticatedSessions, transport: Transport) {
  const server = createCustomerMcpServer(authenticatedSessions);
  await server.connect(transport);
  return server;
}
```

[`examples/customer-embed.ts`](https://github.com/OctaPointees/octap-core/blob/dev/ts-sdks/packages/mcp/examples/customer-embed.ts) in the octap-core repository mirrors this snippet; a protocol test checks that they stay identical and executes the example through an MCP client. The host's configured token verifier must populate `http.authInfo`; `authenticatedSessions` maps that validated request identity to the member. Never use the MCP session ID or model-supplied arguments as authentication. If validated auth info is absent or cannot resolve a valid member UUID, the tool returns an error without making a Core API request.

## Available Tools

The read tools below change nothing. Every tool declares an output schema and returns structured
content as well as JSON text, built from whitelisted fields only: voucher serials, API keys,
webhook secrets, invitation tokens, tax and identity numbers never reach the model.

Member tools (stdio with an API key, and `serve-http`):

- **`get_member_balance`**: confirmed and pending point balances, plus the observation checkpoint/time.
- **`list_member_transactions`**: `{ transactions, nextCursor }`, newest first, up to 50 per page (default 20). Pass `nextCursor` back as `cursor` for the next page.
- **`list_member_vouchers`**: `{ vouchers }`, up to 50 (default 20), with titles and redemption status. Serial codes are omitted.

Over `serve-http` only (they read the signed-in user's console routes):

| Tool                                             | What it answers                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `get_connection`                                 | Which organization and persona the session is connected as, when the sign-in expires, and the time now                                                                                                                                                                                                                          |
| `get_organization`                               | Display and legal name, type, status, and whether vouchers need an Owner's approval                                                                                                                                                                                                                               |
| `get_sign_in_origins`                            | Which web origins may receive a customer's sign-in (read-only)                                                                                                                                                                                                                                                    |
| `find_member`                                    | Members by name, email or phone (`query`), status or membership level (`levelId`), paged; each with their level                                                                                                                                                                                 |
| `get_member`                                     | One member's profile and balance, optionally with recent transactions and vouchers held                                                                                                                                                                                                                           |
| `list_vouchers`                                  | The reward catalog, filtered by status (e.g. `PENDING_APPROVAL`) or words in the title or code, with supply left                                                                                                                                                                                                  |
| `get_voucher`                                    | One voucher in full, with its latest approval request and rejection reason                                                                                                                                                                                                                                        |
| `list_voucher_batches`, `get_voucher_batch`      | Imported batches with their status counts, and one batch's vouchers                                                                                                                                                                                                                                               |
| `list_campaigns`, `get_campaign`                 | Campaigns (time-boxed promotions) with their window, earn boost, whether the boost is live and whether they are over, and one campaign's vouchers                                                                                                                                                                 |
| `get_program`                                    | The loyalty program: earn rate, how long points last, and whether the on-chain rules match                                                                                                                                                                                                                        |
| `get_membership`                                 | Membership levels (OCT-425): who runs them (off, OctaP by a rule, the merchant's server), the rule and its unit (points, money in the organization's currency and its smallest unit, purchases), how customers move down, and each level's target, extra points and customers now                                 |
| `get_member_level`                               | 1 to 20 members' level and how far each is from the next one, closest first; with one member, their latest level changes (from, to, why, by a person, an API key or OctaP, never a user id)                                                                                                                       |
| `get_budget`                                     | Points budget left, share used, low-budget warning, lowest shard, recent top-ups                                                                                                                                                                                                                                  |
| `list_api_keys`                                  | API keys with name, prefix, scopes, status, environment (`LIVE` or `SANDBOX`), created and last used                                                                                                                                                                                                              |
| `get_refund_policy`, `get_refund_policy_history` | The current voucher refund policy, and earlier versions                                                                                                                                                                                                                                                           |
| `list_webhook_endpoints`                         | Where events are sent (URLs without their query string) and whether each is enabled                                                                                                                                                                                                                               |
| `list_webhook_deliveries`                        | Recent deliveries by status or endpoint, with attempts and the last HTTP status and error                                                                                                                                                                                                                         |
| `list_staff`, `list_invitations`                 | Who can sign in to the console, and pending invitations                                                                                                                                                                                                                                                           |
| `list_transactions`                              | The whole organization's points transactions, filtered by type, status, member or dates, paged                                                                                                                                                                                                                    |
| `get_program_analytics`                          | Points earned, redeemed and reversed, active vs enrolled members, voucher claims and redemptions, daily trend                                                                                                                                                                                                     |
| `search_request_logs`, `get_request_log`         | The integration's API calls by time, status, route or key environment (`SANDBOX`, `LIVE`), and one call by its request id (error code and message, the key's name and prefix; never the full error body)                                                                                                          |
| `get_api_errors`                                 | Failing calls grouped by route, status and error, most frequent first                                                                                                                                                                                                                                             |
| `get_api_usage`                                  | Request count, error rate and latency in total, per category, per route and per API key                                                                                                                                                                                                                           |
| `get_program_insights`                           | "How are we doing?" in one call: this period against the one before, days of budget left at this pace, vouchers expiring unused within 7 days, member segments, top vouchers, and the signals Core noticed (`EARN_DOWN`, `BUDGET_LOW`, …)                                                                         |
| `get_voucher_performance`                        | Each voucher's claims, redemptions and unused expiries in a period, most claimed first, optionally one campaign's                                                                                                                                                                                                 |
| `get_campaign_performance`                       | Each campaign running in a period: earns its multiplier boosted and their points, its vouchers claimed and redeemed                                                                                                                                                                                               |
| `get_member_segments`                            | Members active (30 days), lapsing (to 90 days), dormant or never transacted                                                                                                                                                                                                                                       |
| `get_member_summary`                             | One member's confirmed totals in a period and since they joined, and their first and last activity, in one call: no paging through transactions to add up                                                                                                                                                         |
| `export_csv`                                     | A download link for a CSV file (transactions, vouchers, program report; members and the audit log for Owners), valid once for 5 minutes. The file goes to the user, never into the conversation. A file over 100,000 rows is made in the background instead: the answer has a `jobId`                             |
| `get_export`                                     | A background export's status, and once it is ready, a one-time Core download link for 5 minutes (never a storage URL). The file is kept for a day                                                                                                                                                                 |
| `top_members`, `list_member_segment`             | Members with the most points or transactions; members who never redeemed, inactive ones and new ones                                                                                                                                                                                                              |
| `preview_voucher_plan`                           | Checks a voucher plan without creating anything: every rule Core would refuse it for, the most it can cost against an optional budget (a hard cap only for a fixed amount with a supply), how many members of a group can already pay its points, and how many vouchers get used, from the organization's history |
| `get_audit_log`                                  | Who did what, newest first. The Owner reads every entry; a Business Developer only API key, webhook endpoint, delivery and sandbox reset entries, which Core filters (OCT-433)                                                                                                                                    |
| `list_mcp_tool_calls`                            | Owner only: what AI assistants did (tool, outcome, what a confirmed change changed)                                                                                                                                                                                                                               |
| `trace_key` | One fact followed from a single key (request id, transaction id, voucher copy id, serial, Sui digest or order reference): the API call and key behind each chain write, the chain status, the sealed day and every webhook delivery |
| `list_sealed_records`, `verify_sealed_record` | Owner only: the days sealed on Sui, and one day recomputed from today's records and compared with OctaP's stored copy of the seal (`@octap/verify` checks it against Sui) |
| `search_docs`, `read_doc`                        | The developer docs (docs.octap.biz), searched and read as Markdown, also over stdio. Each page is also a resource, `octap://docs/<path>`                                                                                                                                                                          |

### Write tools (`serve-http`, only when the user allows changes)

A host that asks for the `mcp:write` scope shows the user an **Also allow it to make changes** box on
Core's sign-in page, unticked by default. Only when the user ticks it do the write tools appear; any
other connection stays read-only, and Core refuses its writes (403).

Every change takes two calls. The tool named for it only **prepares** the change: Core stores the
exact request, bound to the user, organization and MCP host, and the tool returns a plain summary and
a `confirmationId`. Nothing changes yet. **`confirm_change`** makes the change once the user agreed.
The id works once, for that request only, within 5 minutes; a retry with the same id returns the
first result instead of changing anything twice. Core checks the persona again on the write, and
records it in the audit log as the user, like a change from the Console. Its answer has a `nextStep` (a
voucher still publishing on-chain is live only once a read shows `PUBLISHED`; a batch is read with
`get_voucher_batch`) and, for a batch import or action, the `batch` it made or changed.

The dashboard assistant (client `octap-dashboard-assistant`) gets the write tools but never
`confirm_change`: the user confirms its changes in the console chat (OCT-422). Its write tools, their
`nextStep` and the session instructions say so (`createServer({ confirmedBy: 'user' })`): the model asks
the user to press Confirm on the card, and never mentions a tool it doesn't have.

| Tool                                                                                         | What it prepares                                                                                        | Owner                  | Developer                                 |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ---------------------- | ----------------------------------------- |
| `create_voucher`                                                                             | A new voucher, always a draft, of any kind the console offers (see below)                               | ✅                     | ✅                                        |
| `update_voucher`                                                                             | Field changes, the offer of a draft included (a Developer: drafts only)                                 | ✅                     | ✅                                        |
| `submit_voucher`                                                                             | Send a draft to an Owner for approval                                                                   | — (an Owner activates) | ✅                                        |
| `withdraw_voucher`                                                                           | Take a submitted voucher back to draft                                                                  | ✅                     | ✅                                        |
| `activate_voucher`                                                                           | Publish a draft (terms go on-chain) or resume a paused voucher                                          | ✅                     | ✅ where Core allows                      |
| `pause_voucher`                                                                              | Stop new claims                                                                                         | ✅                     | —                                         |
| `approve_voucher`, `reject_voucher`                                                          | Decide a voucher waiting for approval                                                                   | ✅                     | —                                         |
| `import_vouchers`                                                                            | Up to 100 vouchers as one draft batch; existing codes are reported, not overwritten                     | ✅                     | ✅                                        |
| `activate_voucher_batch`                                                                     | Publish a batch's draft and waiting vouchers, as the user saw them                                      | ✅                     | ✅ (goes to an Owner when approval is on) |
| `pause_voucher_batch`, `resume_voucher_batch`                                                | Stop or restart claims on a batch                                                                       | ✅                     | —                                         |
| `archive_voucher_batch`                                                                      | Put a batch away; live vouchers stay live                                                               | ✅                     | ✅                                        |
| `create_campaign`                                                                            | A new draft campaign: a window (without `startsAt`, from when it is confirmed), and an earn boost or none (it only groups vouchers)                     | ✅                     | ✅                                        |
| `activate_campaign`, `pause_campaign`, `resume_campaign` | Approve, pause or resume a campaign (ending or archiving one is done in the console)                                                              | ✅                     | —                                         |
| `activate_campaign_vouchers`, `archive_campaign_vouchers`                                    | A campaign's vouchers, like a batch; refused once the campaign is over                                  | ✅                     | ✅                                        |
| `pause_campaign_vouchers`, `resume_campaign_vouchers`                                        | Stop or restart claims on a campaign's vouchers                                                         | ✅                     | —                                         |
| `update_member_details`                                                                      | A member's metadata                                                                           | ✅                     | —                                         |
| `rename_api_key`, `revoke_api_key`                                                           | By key prefix; creating a key is never offered (its secret would land in the chat)                      | ✅                     | ✅ read-only keys                         |
| `set_refund_policy`                                                                          | A new policy version from the current one, showing only what changes                                    | ✅                     | —                                         |
| `set_voucher_approval_required`                                                              | Owner approval of Developers' vouchers on or off                                                        | ✅                     | —                                         |
| `update_organization_display`                                                                | Display name or logo (legal details go through the System Admin)                                        | ✅                     | —                                         |
| `enable_webhook_endpoint`, `disable_webhook_endpoint`                                        | Start or stop sending events to an endpoint; registering one or rotating its secret is never offered    | ✅                     | —                                         |
| `replay_webhook_delivery`                                                                    | Send a failed delivery again                                                                            | ✅                     | ✅                                        |
| `set_webhook_endpoint_events`                                                                | Choose which event types an endpoint receives, or every type                                            | ✅                     | —                                         |
| `replay_webhook_deliveries`                                                                  | Send again every failed delivery of an endpoint since a time                                            | ✅                     | ✅                                        |
| `send_test_webhook`                                                                          | A `webhook.test` event with your message to one endpoint, tried once                                    | ✅                     | ✅                                        |
| `sandbox_earn`                                                                               | Test points for a member on the sandbox ledger, under a sandbox write key (OCT-433). Nothing real moves | ✅                     | ✅                                        |
| `sandbox_redeem`                                                                             | Spends a member's test points for a discount, reserved and settled at once                              | ✅                     | ✅                                        |
| `reset_sandbox`                                                                              | Deletes every test balance and sandbox transaction; audited as `sandbox.reset`                          | ✅                     | ✅                                        |
| `confirm_change`                                                                             | Makes a prepared change (the only tool that writes)                                                     | ✅                     | ✅                                        |

**Contacts are hidden from every host.** Over `serve-http`, the read tools' answers show every customer's and
staff member's `email` and `phoneNumber` (and any email inside another string) as `[hidden]`, for every MCP
host, not only the dashboard assistant; the output schemas stay as they are. `find_member` still finds a
customer by email or phone, since Core matches it. To see a contact, the user opens the member in the console
(`consoleLinks`, or the member cards of the OctaP card). Write tools' summaries are left as they are: they
repeat what the user typed.

**The OctaP card (MCP App).** With console links on, the tools whose answers carry links or a change to confirm
are linked (`_meta.ui.resourceUri`) to `ui://octap/card`, an MCP App (`text/html;profile=mcp-app`, spec
2026-01-26) that hosts such as Claude and Claude Desktop draw in the chat: a button per console link, which
opens that page (`ui/open-link`), and for a prepared change its summary with Confirm, which calls
`confirm_change` as the user's own click, and Cancel. It is plain HTML and JavaScript with no outside resource;
hosts without MCP Apps (Claude Code, most IDEs) ignore it and show the answer as text. The card shows only
what the answer is about: a card per member, a button per other record, and a page link only when no record is
named. A host that declares `io.modelcontextprotocol/ui` at `initialize` gets instructions not to repeat the
links in the text; any other host is asked to link each name where it first appears.

**Voucher offers.** `create_voucher`, `update_voucher` and each `import_vouchers` item take the console form's
offer: `discountType` (`PERCENTAGE`, `FIXED_AMOUNT`, `FREE_ITEM`), or `kind` `BUY_X_GET_Y`, `FREE_SHIPPING`,
`FIXED_PRICE` or `CUSTOM`, with `minOrderVnd`, `maxDiscountVnd` (percent off and free delivery), `appliesTo`,
`item`, `buyQuantity`/`getQuantity`, `priceVnd` and `benefit`. The server builds the same `octap.benefit.v1`
terms the form writes, never free-form JSON, and refuses what the form refuses (a field that doesn't apply to
the kind, a special price without a price…). A plain discount with no offer field is sent as before, without
terms. The terms go on-chain when the voucher is activated and never change afterwards; a change to a draft
merges into its own terms, and a discount can't become a kind without a `discountType` (Core can't clear it).

The prepare tools are annotated `readOnlyHint: true` (they change nothing); `confirm_change` is
`readOnlyHint: false`, `destructiveHint: true`, so a host asks the user before running it. MCP
elicitation is not used yet: the server builds a stateless MCP server per request, which can't hold
an elicitation round trip.

### Tools and prompts per persona (`serve-http`)

| Persona            | Tools                                                                                                                                                                                                                                                                                                                                                                                                              | Prompts                                                                                                                                   |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Business Developer | `get_connection`, `get_organization`, `get_sign_in_origins`, `find_member`, `get_member`, `get_members`, `get_member_balance`, `list_member_transactions`, `list_member_vouchers`, `list_vouchers`, `get_voucher`, `list_voucher_batches`, `get_voucher_batch`, `list_campaigns`, `get_campaign`, `get_program`, `get_membership`, `get_member_level`, `get_budget`, `list_api_keys`, `list_webhook_endpoints`, `list_webhook_deliveries` | `find_customer`, `check_member_transactions`, `summarize_member`, `review_api_keys`, `check_webhooks`, `program_summary`, `weekly_report` |
| Business Owner     | every Developer tool, plus `get_refund_policy`, `get_refund_policy_history`, `list_staff`, `list_invitations`                                                                                                                                                                                                                                                                                                      | every Developer prompt, plus `review_pending_vouchers`, `check_budget`, `review_console_access`, `win_back_members`                       |

The map lives in [`src/personas.ts`](https://github.com/OctaPointees/octap-core/blob/dev/ts-sdks/packages/mcp/src/personas.ts). It decides what each persona sees, not what it may read: Core
checks the organization, the write rules and the persona on every call. Every Developer tool reads
a route Core opens to both personas; the Owner extras are the reads Core keeps for Owners (the refund policy, staff and
invitations). stdio with an API key offers the three member tools.

### Resources

Hosts that support MCP resources can attach reference data to a conversation instead of the model
calling a tool for it: `octap://organization` (name, status, time zone, currency), `octap://program`
(earn rate, how long points last) and, for Owners, `octap://refund-policy`. Each read is recorded in
Core's tool-call trail like a tool (`resource_organization`, …).

### Fewer, faster calls

- **One-call answers.** `get_program_insights`, `get_member_summary` and `get_members` answer what a
  model would otherwise page through lists for. The list tools say so in their descriptions.
- **Several matches.** When `find_member` matches more than one member, its `note` tells the model to
  ask the user which one instead of reading every match.
- **Dates and money.** `get_connection` returns the organization's time zone, currency and the time now, and
  every date input asks for that time zone. A time already past is refused when a change is prepared.
- **Token check.** `serve-http` remembers Core's answer for a token for 30 seconds (never past its
  expiry), so a conversation doesn't wait for a token check before each call. Core still checks the
  token on every request a tool makes.
- **Where time goes.** `list_mcp_tool_calls` shows `coreMs`, Core's own time per call. Long gaps
  between calls with small `coreMs` are the host and the model.

## Error Handling & Tenant Isolation

- **Non-existent or cross-tenant members**: When looking up a member ID that does not exist or belongs to another organization, Core responds with HTTP 404. The adapter returns the same `"No member with this id in the configured organization."` either way, so it cannot be used to probe other organizations. Each tool names what a 404 means for it (member, voucher, batch).
- **LLM-friendly messaging**: every refusal says what to do next: sign in again (401), tell the user (403, Owner-only reads), look the id up first (404), read again (409), fix the inputs (400). Rate limits and temporary failures advise the model not to loop or retry within the same turn.
- **Diagnostics**: Operational events and errors are logged strictly to `stderr`, preserving `stdout` for clean JSON-RPC communication.

## Verification (octap-core repository)

In a checkout of [octap-core](https://github.com/OctaPointees/octap-core), after `npm run build` from the repository root, run `npm run test:mcp:e2e`. This starts disposable PostgreSQL and Redis containers plus a local Core API, seeds two organizations and members plus a read-only API key for one organization, then connects an MCP client to the compiled stdio CLI. It checks all three tools with a valid key, generic 404 responses for cross-tenant reads, safe permission errors with an invalid key, and eager startup failure when `OCTAP_API_KEY` is missing. Docker is required; the disposable services are stopped when the script exits.

`npm run eval:mcp` checks how a model uses the tools: it asks Claude scripted questions ("how many
points has Alice earned since she joined?", an ambiguous name, a member name carrying instructions)
against an in-memory server with fixed data, and fails a case that pages, reads the wrong member or
follows injected text. It calls the Anthropic API (it costs money, so it is not part of `npm test`):
install `@anthropic-ai/sdk` and sign in (`ANTHROPIC_API_KEY` or `ant auth login`) first.
`EVAL_MODEL` picks the model (default `claude-opus-5-5`), `EVAL_CASE` one case.
