# mcp-auth

OAuth 2.1 authorization server for MCP hosts (OCT-293). A Business Owner or Business Developer signs
in to the OctaP MCP server with the same Google account they use on the Console, and the host gets a
short-lived access token bound to that user, one organization and their persona there.

## Flow

1. The MCP server (`octap-mcp serve-http`) answers an unauthenticated request with 401 and its
   RFC 9728 metadata, which names Core as the authorization server.
2. The host reads `/.well-known/oauth-authorization-server` and registers at `POST /oauth/register`
   (RFC 7591, public clients only). The client id is self-contained and HMAC-signed with
   `MCP_OAUTH_SIGNING_KEY`, so registration stores nothing.
3. `GET /oauth/authorize` (PKCE S256 required, `scope=mcp`, optional RFC 8707 `resource`) shows a
   page with Google sign-in. The Google ID token must carry the request id as its `nonce`, so a token
   minted for the Console or another request is refused. A user in several organizations picks one.
4. `POST /oauth/token` exchanges the one-time code (60 s) for an opaque `octap_mcp_…` token (1 h).
   `POST /oauth/revoke` deletes one. There are no refresh tokens: the host signs in again.

Pending requests, codes and tokens live in Redis under SHA-256 keys with their TTL.

## Using a token

`ConsoleAccessGuard` accepts an MCP token on `/v1/console/...` routes alongside the Google ID token,
narrowed to the bound organization's `:organizationId` (another organization is 403), and never on
platform-admin routes. It reads with GET only, unless the write rules below let a change through. Every use reloads the user's memberships: a suspended
membership or a changed persona drops the token (401). The route's own membership and persona checks
still run. `GET /v1/console/mcp/token` tells the MCP server what a token is bound to; `GET
/v1/console/me` with a token lists only the bound organization.

## Writes (OCT-314)

- **Scope.** A host asks for `mcp:write` next to `mcp`. After Google, the sign-in page then always
  shows the organization step, even for one organization, with an "Also allow it to make changes"
  box, unticked by default; the token gets `mcp:write` only when the user ticks it (`chooseOrganization`'s
  `allowWrite`). A read-only host with one organization is connected straight after Google. The
  dashboard assistant's token never has it.
- **Opt-in routes.** A non-GET request with an MCP token passes only on a route marked
  `@McpWritable({ type, param | resultId })` and only with `mcp:write`. Today: vouchers, voucher batches, a member's `PATCH`,
  renaming and revoking an API key, the refund policy, the organization's profile and settings, and
  enabling, disabling and replaying webhooks, and the sandbox's earn, redeem and reset (OCT-433). Never a route that returns a secret (creating an API
  key, registering a webhook endpoint, rotating its secret) or one that changes access (staff,
  invitations). Every other write
  is 403.
- **Confirmation.** The host first prepares the change (`POST .../mcp/confirmations`, `@McpPrepare()`):
  `McpConfirmationService` stores the exact method, path and body, bound to the user, organization
  and MCP client, for 5 minutes, and returns an id and the summary to show. The write then carries
  `X-Mcp-Confirmation: <id>`. The guard checks it belongs to this connection and matches the request,
  then takes it in one Redis step (compare and delete), so two requests at once make it once. A request
  refused there (another connection, an altered request) leaves it pending for its owner. When the route
  then refuses the write (a 4xx: its own checks, a duplicate code, the persona), nothing was made, so
  `McpConfirmationInterceptor` puts it back with the time it had left: a second press shows the same
  reason, not "already made". A 5xx may follow a change that was made, so it stays used.
- **The dashboard assistant (OCT-422)** prepares changes with its own token like any host, but never
  makes one: the guard refuses `X-Mcp-Confirmation` from its token. The user confirms in the chat: their
  console request, signed in with Google, carries `X-Assistant-Confirmation: <id>`, which the guard
  uses up the same way, bound to the user, the organization and the assistant.
- **Idempotency.** The id is the idempotency key: `McpConfirmationInterceptor` keeps the answer for
  10 minutes, and a retry of the same request with the same id gets it back without running again.
- **Audit.** The guard sets the user as the actor, so the change is in the audit log (OCT-333) like
  one made from the Console, and the call is in the per-user MCP tool-call trail (OCT-296).

## Connected apps (OCT-305)

Each token from `POST /oauth/token` is also indexed under its user (`mcp-oauth:user:<userId>`, a sorted
set of token hashes scored by expiry), so a user sees and ends their own connections with the Google
console sign-in:

- `GET /v1/console/mcp/connections` (`?organizationId=` for one organization): host name,
  organization, persona, whether it can make changes, sign-in time and expiry, newest first. Each has
  an opaque id, an HMAC of the token hash; never the token or its hash.
- `DELETE /v1/console/mcp/connections/:connectionId` signs one out (`{ signedOut: 1 }`; 404 for an ended one or
  another user's); `DELETE /v1/console/mcp/connections` signs out all of the user's (`{ signedOut }`).

The index drops a token on revoke, on membership loss, on expiry and on sign-out. An MCP token can't
reach these routes. Dashboard assistant tokens are not indexed: Core revokes them after each turn.
Tokens issued before OCT-305 aren't listed; they expire within the hour.

## Owner controls (OCT-437)

- **Settings.** `organizations.mcp_enabled` and `mcp_writes_enabled` (both default true), read with
  `GET .../mcp-settings` (Owner or Business Developer) and changed with `PUT .../mcp-settings` (Owner,
  audited `organization.mcp_settings_updated`). Neither route opts in to MCP writes, so an MCP token
  can't change them.
- **Applied on every use.** `issueCode` refuses an organization with MCP off (403) and drops
  `mcp:write` from the code while writes are off. `authenticate` reads the settings too: MCP off ends
  the token (403, then 401); writes off answers `mcp:write`-less scopes, so the MCP server stops
  offering write tools and the guard refuses writes, until the Owner turns writes back on. The dashboard
  assistant's tokens follow neither setting.
- **The organization's index.** `exchangeCode` also indexes each token under its organization
  (`mcp-oauth:org:<organizationId>`), like the user's. Turning MCP off signs out every token in it.
  `GET .../mcp/connections` lists them for the Owner with who signed in, and `DELETE
  .../mcp/connections/:connectionId` signs out anyone's; an MCP token can't list them. Tokens issued
  before OCT-437 aren't in the index; `authenticate` still refuses them when MCP is off.
- **One person's access.** `organization_memberships.mcp_access` (`ALLOWED` by default, `READ_ONLY`,
  `BLOCKED`) sits on top of the organization's settings: the stricter applies, in `issueCode` and on
  every `authenticate`. `BLOCKED` refuses the sign-in and ends the person's tokens in the organization
  (403 with `MCP_BLOCKED_MESSAGE`, unless MCP is off for everyone); `READ_ONLY` drops `mcp:write` like
  writes off does. `GET .../mcp/people` (Owner) lists the active Owners and Developers with their access
  and open connections; `PUT .../mcp/people/:userId` sets it (audited
  `organization.member_mcp_access_updated`), signs out their tokens when it blocks, and refuses the
  Owner's own. `GET .../mcp-settings` answers `yourAccess`. The dashboard and the dashboard assistant
  are untouched.
- **In the audit log, so in the seal.** The tokens live in Redis, so each connection leaves audit rows:
  `mcp.signed_in` (written before the token exists: no row, no token) and `mcp.signed_out` with a
  `reason` (`SELF`, `OWNER`, `MCP_OFF`, `BLOCKED`, `HOST`, `ACCESS_LOST`; an expiry leaves none), target
  `mcp_connection` and the same connection id the lists show. In a request an MCP tool call makes, the
  first audited write of each transaction is preceded by `mcp.tool_call_made` (target the call id,
  `changes: { tool, client }`), same actor and request id, committed with it (`recordAudit`). The
  daily evidence seals every audit row, so these too; reads stay in `mcp_tool_calls` only. The dashboard
  assistant's tokens leave no connection rows.
- **Tool-call summary.** `GET .../mcp-tool-calls/summary?from&to` (Owner, 30 days by default, at most
  92): counts by outcome in all, per UTC day, for the 10 most used tools and per person. Each tool-call
  entry now carries `clientName`.

## Configuration

`MCP_OAUTH_ISSUER_URL` (Core's public origin, no path) and `MCP_OAUTH_SIGNING_KEY` (32-byte base64);
unset, these routes answer 503. The sign-in page runs Google Identity Services on Core's origin, so
add that origin to the authorized JavaScript origins of the `CONSOLE_GOOGLE_CLIENT_ID` client.

## Known gaps

- No refresh tokens; tokens last one hour.
- No MCP elicitation for writes yet: the confirmation is the host's own approval of `confirm_change`.
- One persona's tool set for everyone; persona-based tool sets are OCT-294.
- A lost Redis signs everyone out; registered clients survive (they are stateless).
