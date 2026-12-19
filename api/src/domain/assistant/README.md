# assistant

The dashboard assistant (OCT-308). A signed-in console user asks a question about their
organization and gets a streamed answer from an OpenAI model, which reads the
organization through the OctaP MCP server with exactly the permissions an MCP host would have.

## Flow

`POST /v1/console/organizations/:organizationId/assistant/messages` (Google console sign-in only;
an MCP token is refused) with `{ message, history? }`:

1. `AssistantService.prepare` checks the settings (503 until `OPENAI_API_KEY`, `OPENAI_MODEL`,
   `OCTAP_MCP_PUBLIC_URL` and MCP sign-in's `MCP_OAUTH_ISSUER_URL` and `MCP_OAUTH_SIGNING_KEY` are
   set; the MCP server can't start without MCP sign-in), the body limits (400), the membership (403)
   and the per-user rate limit (429, `ASSISTANT_RATE_LIMIT_PER_MINUTE`, default 10). These fail as
   plain JSON errors. An empty assistant turn in the history (one that ended in a refusal or a limit
   before any text) is dropped; an empty user turn is a 400.
2. It issues a 10-minute MCP access token for this user, organization and persona
   (`McpOAuthService.issueAssistantToken`, client id `octap-dashboard-assistant`), bound to
   `<OCTAP_MCP_PUBLIC_URL>/mcp`. It is an ordinary MCP token: the MCP server introspects it and gets
   the persona's tool set (OCT-294), and Core rechecks the membership on every tool call, so a
   suspended user is cut off mid-conversation.
3. `OpenAiAssistantClient` (`infra/clients/openai`) calls the Responses API with its `mcp` tool
   (`require_approval: never`, `store: false`), so OpenAI's servers call the MCP server directly with
   the token. The model is a setting (`OPENAI_MODEL`): pick one that supports the MCP tool. A turn
   stops at 12 tool calls (`tool_limit`); a call cut off there logs its usage marked `partial`,
   since OpenAI reports usage only with the finished response. The client maps the stream to the
   events in `infra/clients/assistant-model.ts`.
4. The answer streams back as server-sent events (`AssistantStreamEvent` in `@octap/contracts`):
   `text`, `tool`, `tool_error`, `refusal`, then `done` or `error`, with an SSE comment every 15 s
   so a proxy doesn't close a quiet stream. The token is revoked when the turn ends, however it ends;
   a client that disconnects while the turn is being prepared gets no model call.

The persona and organization in the system prompt come from the verified sign-in, never from the
browser. Nothing is stored: the browser sends the history (at most 40 turns and 60000 characters).
Logs carry the request id, organization, persona, tool names, token usage and outcome; never message
text, tool results, the OpenAI key or the MCP token. Each turn that reached the model also leaves its token
counts in `assistant_turn_usage` (`AssistantUsageService`); an Owner reads the sums at
`GET /v1/console/organizations/:organizationId/assistant-usage`. A failed record is logged, never
turned into an error: the answer was already sent.

The console saves each chat in `assistant_chats` (`AssistantChatsService`), for the user alone: its title,
whether it is archived and its turns, under `/v1/console/organizations/:organizationId/assistant/chats`.
The turns are the console's record; the model is still asked with the `history` each message sends.

## Privacy and cost

Member data the tools return (names, points, balances) is sent to OpenAI as model input. Email
addresses and phone numbers are not: the MCP server shows them, and any email inside another string (an
audit actor label falls back to a user's email), as `[hidden]` to this assistant's tokens
(client `octap-dashboard-assistant`), so they never reach the model or the follow-up memory in Redis.
The console still shows them: asked for a contact, the assistant shows the member in an `octap-members`
block, and opening it loads the member from Core with the user's own sign-in.

Each turn costs tokens; the rate limit, the tool-call cap and `max_tokens` keep one user from
running up the bill, and the plan's `assistantTokensMonthly` caps each organization: a turn's input
and output tokens are added to its license month (`license_usage.assistant_tokens`, with
`license.usage_threshold` at 80% and 100%), and once the month reaches the limit a new question is
refused with 402 `LICENSE_LIMIT_REACHED` until the next license month. The turn under way finishes.

## Planning a voucher

Asked for a promotion ("lapsed members back in December, 10 million VND"), the prompt has the model
draft a voucher and check it with `preview_voucher_plan` (`POST .../analytics/voucher-plan`, read-only)
before showing it: Core lists every rule the draft breaks and the most it can cost against the budget,
and estimates its use from the organization's history. The answer keeps the cap apart from the
estimates, and the user creates the voucher in the console: the assistant cannot.

## Local development

The MCP server must be reachable from the internet, because the provider's servers call it: run
`octap-mcp serve-http` behind a temporary tunnel and set `OCTAP_MCP_PUBLIC_URL` to the tunnel's
origin, or point it at the deployed server (OCT-307).

## Changes, confirmed by the user (OCT-422)

The assistant's token has `mcp:write`, so the model can call the write tools (`create_voucher`, …).
Each only **prepares** the change: Core stores the exact request for this user, organization and the
assistant, for 5 minutes. The model never makes it: `confirm_change` is not among its tools, and the
console guard refuses a confirmation sent with the assistant's token. The prompt tells it to ask the
user to press Confirm, and never to say a change is made, even when told to skip asking.

When a tool's output names a prepared change, the stream sends a `confirmation` event with Core's
stored change (`McpConfirmation`: summary, method, path, body, expiry), not anything the model wrote.
The chat shows it as a card:

- **Confirm**: the console sends that exact request, signed in with Google as the user, with
  `X-Assistant-Confirmation: <confirmationId>`. The guard uses the confirmation up (once, for exactly
  that request, for the user it was prepared for); the route's own membership and persona checks run as
  for any console change, and the audit log names the user. A second click gets the first answer back.
- **Cancel**: `DELETE /v1/console/organizations/:organizationId/assistant/confirmations/:confirmationId`.
- **A check on the answer**: a model can say "press Confirm" without having prepared anything, which
  leaves the user with no card. When an answer invites a Confirm (`asksToConfirm`) and the turn streamed
  no `confirmation`, Core tells the model so once (`UNPREPARED_NUDGE`) and lets it prepare the change, or
  correct itself, in the same turn; the turn log counts these (`unpreparedClaims`). It doesn't when the
  user still has a change waiting from an earlier message (`McpConfirmationService.hasPending`, or when
  that can't be read), so a card is never prepared twice; nor when a tool prepared a change whose card
  Core couldn't read back: that is logged, and the answer ends with `UNSHOWN_NOTE`. The second attempt
  gets what is left of the turn's 12 tool calls and what the first one read.
- `GET` on the same path shows a pending change; both are for the user's Google sign-in only. After 5
  minutes the change is gone (404, and Confirm answers 409): the user asks again.

## Not here yet

Audit-trail entries for the assistant's own tool calls (OCT-296).
