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
text, tool results, the OpenAI key or the MCP token.

## Privacy and cost

Member data the tools return (names, points, balances) is sent to OpenAI as model input. Email
addresses and phone numbers are not: the MCP server shows them, and any email inside another string (an
audit actor label falls back to a user's email), as `[hidden]` to this assistant's tokens
(client `octap-dashboard-assistant`), so they never reach the model or the follow-up memory in Redis.
The console still shows them: asked for a contact, the assistant shows the member in an `octap-members`
block, and opening it loads the member from Core with the user's own sign-in.

Each turn costs tokens; the rate limit, the tool-call cap and `max_tokens` keep one user from
running up the bill.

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

## Not here yet

Write actions (they will stream a confirmation event first), saved conversations, the chat panel
(OCT-309), and audit-trail entries for tool calls (OCT-296).
