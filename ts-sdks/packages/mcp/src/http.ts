import { createServer as createNodeServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  OAuthError,
  OAuthErrorCode,
  createMcpHandler,
  getOAuthProtectedResourceMetadataUrl,
  oauthMetadataResponse,
  requireBearerAuth,
  type AuthInfo,
  type AuthMetadataOptions,
  type OAuthMetadata,
  type OAuthTokenVerifier,
} from '@modelcontextprotocol/server';
import { consoleCoreClient, introspectToken } from './console-client.js';
import { instructionsForPersona, promptsForPersona, toolsForPersona } from './personas.js';
import { createServer, type CreateServerOptions } from './server.js';
import { hideContacts } from './tool-kit.js';

export const MCP_PATH = '/mcp';
const TOKEN_CHECK_TIMEOUT_MS = 10_000;
/**
 * How long a token Core accepted is trusted without asking again. Every tool call still reaches Core,
 * which checks the token itself, so a token revoked meanwhile can list tools here, never read or change.
 */
export const TOKEN_CHECK_CACHE_MS = 30_000;
const TOKEN_CHECK_CACHE_MAX = 10_000;
/** The scope a host asks for to make changes (OCT-314). Without it, every tool is read-only. */
export const MCP_WRITE_SCOPE = 'mcp:write';
/**
 * The OAuth client id of the tokens Core issues to its dashboard assistant (`ASSISTANT_CLIENT_ID` in
 * Core's mcp-auth). That assistant sends tool results to OpenAI, so its tools never return a contact.
 */
export const DASHBOARD_ASSISTANT_CLIENT_ID = 'octap-dashboard-assistant';
/** Added to the session instructions when answers carry console links and the host shows no card. */
export const CONSOLE_LINKS_INSTRUCTION =
  'Answers may carry consoleLinks, pages of the OctaP console. When you mention a member, voucher, batch or ' +
  'campaign, write its name as a Markdown link to its page where it first appears, e.g. [Lan Nguyen](url). ' +
  'Do not add a separate sentence or list of console links.';
/**
 * Instead, for a host that draws MCP Apps: the OctaP card under the answer already has a button for each
 * record, so links in the text would only repeat it.
 */
export const CARD_INSTRUCTION =
  'This app shows an OctaP card under each answer with a button for every member, voucher, batch or campaign ' +
  'it names, which opens it in the console. Do not write console links or "open in the console" sentences. ' +
  'The card also has Confirm and Cancel buttons for a prepared change: the user may press one there instead of ' +
  'answering you, and you may not be told. So never say a prepared change was not made, and never prepare it ' +
  'again, without reading it first (list_vouchers with its code, get_voucher_batch, list_campaigns).';
/** The extension a host declares when it draws MCP Apps (`io.modelcontextprotocol/ui`). */
export const MCP_APPS_EXTENSION = 'io.modelcontextprotocol/ui';
/**
 * Every host: contacts are hidden from the model (`hidden-contacts.ts`), and the profile details a store asks
 * for at sign-in are never in a tool's answer. Without the second sentence a model told "what is her date of
 * birth" answers that the member has none, when the store may well have it.
 */
export const HIDDEN_CONTACTS_INSTRUCTION =
  'Email addresses and phone numbers are never shown to you: tools show them as [hidden]. You can still find ' +
  'a customer by email or phone with find_member. If the user asks for a contact, say you do not see contact ' +
  "details and that they can see them on the member in the console. A member's other personal details (date " +
  'of birth, gender, address, occupation, monthly income, marital status, marketing consent) are kept from you ' +
  'too, even when the store collected them: if asked, say only that you are not given them and that they can ' +
  'see them on the member in the console. Do not say the member has none, and do not guess whether they do.';

export interface HttpServerOptions {
  /** Core's base URL, which is also the OAuth authorization server. */
  apiUrl: string;
  /** This server's public URL, e.g. `https://mcp.octap.example`. The MCP endpoint is `<publicUrl>/mcp`. */
  publicUrl: string;
  /** Core's RFC 8414 metadata. Fetched from Core when omitted. */
  oauthMetadata?: OAuthMetadata;
  /**
   * The OctaP console's base URL, e.g. `https://dash.octap.biz`. When set, every answer links to the
   * console page that shows the same thing (`console-links.ts`), for every host but the dashboard
   * assistant, which runs inside the console already.
   */
  consoleUrl?: string;
  /**
   * Options passed to every per-request `createServer` call, except the Core client and the
   * instructions. `tools` can only narrow the persona's tool set, never widen it.
   */
  server?: Omit<CreateServerOptions, 'client' | 'instructions'>;
}

/** The token facts the tools need, carried in `AuthInfo.extra`. */
export interface OctapAuthExtra extends Record<string, unknown> {
  organizationId: string;
  persona: string;
  userId: string;
  /** The user allowed this connection to make changes (`mcp:write`, OCT-314). */
  canWrite: boolean;
  /** This request initializes a host that draws MCP Apps (the OctaP card), so the instructions say so. */
  showsCard?: boolean;
}

/**
 * Verifies every bearer token with Core. A token Core refuses is `invalid_token` (401 with a challenge).
 * An accepted one is remembered for `TOKEN_CHECK_CACHE_MS` (never past its expiry), by its hash, so a
 * conversation's requests don't each wait for Core's check first. A refusal is never remembered.
 */
export function coreTokenVerifier(apiUrl: string, now = () => Date.now()): OAuthTokenVerifier {
  const accepted = new Map<string, { info: AuthInfo; until: number }>();
  return {
    async verifyAccessToken(token: string): Promise<AuthInfo> {
      const key = createHash('sha256').update(token).digest('hex');
      const cached = accepted.get(key);
      if (cached && cached.until > now()) return cached.info;
      accepted.delete(key);
      const info = await checkWithCore(apiUrl, token);
      if (accepted.size >= TOKEN_CHECK_CACHE_MAX)
        for (const [entry, value] of accepted)
          if (value.until <= now() || accepted.size >= TOKEN_CHECK_CACHE_MAX) accepted.delete(entry);
      const expiresAtMs = (info.expiresAt ?? 0) * 1000;
      accepted.set(key, { info, until: Math.min(now() + TOKEN_CHECK_CACHE_MS, expiresAtMs || Infinity) });
      return info;
    },
  };
}

async function checkWithCore(apiUrl: string, token: string): Promise<AuthInfo> {
  const introspection = await introspectToken(apiUrl, token, AbortSignal.timeout(TOKEN_CHECK_TIMEOUT_MS));
  if (!introspection) throw new OAuthError(OAuthErrorCode.InvalidToken, 'The access token is invalid or expired');
  const extra: OctapAuthExtra = {
    organizationId: introspection.organizationId,
    persona: introspection.persona,
    userId: introspection.userId,
    canWrite: introspection.scopes.includes(MCP_WRITE_SCOPE),
  };
  return {
    token,
    clientId: introspection.clientId,
    scopes: introspection.scopes,
    expiresAt: introspection.expiresAt,
    resource: new URL(introspection.resource),
    extra,
  };
}

export async function fetchAuthorizationServerMetadata(apiUrl: string): Promise<OAuthMetadata> {
  const response = await fetch(`${apiUrl.replace(/\/+$/, '')}/.well-known/oauth-authorization-server`, {
    signal: AbortSignal.timeout(TOKEN_CHECK_TIMEOUT_MS),
  });
  if (!response.ok)
    throw new Error(`Core did not publish OAuth metadata (status ${response.status}). Is MCP sign-in configured?`);
  return (await response.json()) as OAuthMetadata;
}

/**
 * The remote MCP endpoint as a web-standard `fetch` handler (OCT-293). Serves the RFC 9728 protected
 * resource metadata, requires a Core-issued bearer token on `/mcp` (audience-checked against this
 * server), and builds one MCP server per request with a Core client bound to that token. An MCP
 * session id is never authentication: each request is checked on its own.
 */
export async function createHttpHandler(options: HttpServerOptions) {
  const publicUrl = new URL(options.publicUrl);
  const resource = new URL(MCP_PATH, publicUrl);
  const oauthMetadata = options.oauthMetadata ?? (await fetchAuthorizationServerMetadata(options.apiUrl));
  const metadataOptions: AuthMetadataOptions = {
    oauthMetadata,
    resourceServerUrl: resource,
    resourceName: 'OctaP',
    scopesSupported: ['mcp', MCP_WRITE_SCOPE],
    dangerouslyAllowInsecureIssuerUrl: isLoopback(new URL(oauthMetadata.issuer)),
  };
  const resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(resource);
  const gate = requireBearerAuth({
    verifier: coreTokenVerifier(options.apiUrl),
    expectedResource: resource,
    resourceMetadataUrl,
  });
  const mcp = createMcpHandler(({ authInfo }) => {
    const extra = authInfo?.extra as OctapAuthExtra | undefined;
    // The gate ran first, so this only guards against wiring mistakes.
    if (!authInfo || !extra?.organizationId) throw new Error('Unauthenticated MCP request');
    // The persona comes from Core's token check, never from the request or the model (OCT-294).
    const assistant = authInfo.clientId === DASHBOARD_ASSISTANT_CLIENT_ID;
    // The dashboard assistant may prepare a change, never make one: the user confirms it in the chat
    // (OCT-422), so `confirm_change` is not among its tools.
    const personaTools = toolsForPersona(extra.persona, extra.canWrite === true).filter(
      (tool) => !(assistant && tool === 'confirm_change'),
    );
    const personaPrompts = promptsForPersona(extra.persona);
    const narrowed = options.server?.tools;
    const narrowedPrompts = options.server?.prompts;
    const project = options.server?.project;
    const links = options.consoleUrl && !assistant;
    const instructions = instructionsForPersona(extra.persona, extra.canWrite === true, assistant ? 'user' : 'tool');
    return createServer({
      ...options.server,
      ...(assistant
        ? { project: project ? (tool, value) => hideContacts(tool, project(tool, value)) : hideContacts }
        : {}),
      tools: narrowed ? personaTools.filter((tool) => narrowed.includes(tool)) : personaTools,
      prompts: narrowedPrompts ? personaPrompts.filter((prompt) => narrowedPrompts.includes(prompt)) : personaPrompts,
      instructions: [
        instructions,
        HIDDEN_CONTACTS_INSTRUCTION,
        ...(links ? [extra.showsCard ? CARD_INSTRUCTION : CONSOLE_LINKS_INSTRUCTION] : []),
      ].join(' '),
      ...(assistant ? { confirmedBy: 'user' as const } : {}),
      ...(links ? { consoleLinks: { consoleUrl: options.consoleUrl!, organizationId: extra.organizationId } } : {}),
      // No host's model sees a customer's or a staff member's email or phone: they open the console for it.
      hideContacts: true,
      client: consoleCoreClient(options.apiUrl, authInfo.token, extra.organizationId),
    });
  });

  return async (request: Request): Promise<Response> => {
    // DNS-rebinding guard. The URL's host is the request's Host header (`toRequest` builds it from
    // that), which a web-standard Request does not expose as a header.
    if (new URL(request.url).hostname !== publicUrl.hostname)
      return Response.json({ error: 'invalid_host' }, { status: 403 });
    const metadata = oauthMetadataResponse(request, metadataOptions);
    if (metadata) return metadata;
    if (new URL(request.url).pathname !== MCP_PATH) return new Response('Not found', { status: 404 });
    const auth = await gate(request);
    if (auth instanceof Response) return auth;
    // Instructions go out once, with the answer to `initialize`: say there whether the host draws the card.
    const showsCard = await initializesAppHost(request);
    const authInfo = showsCard ? { ...auth, extra: { ...auth.extra, showsCard: true } } : auth;
    return mcp.fetch(request, { authInfo });
  };
}

/** Serves a `fetch` handler on `node:http`, streaming responses (SSE) as they are produced. */
export function listen(handler: (request: Request) => Promise<Response>, port: number, host: string) {
  const server = createNodeServer((req, res) => {
    void toRequest(req, res)
      .then(handler)
      .then((response) => writeResponse(response, res))
      .catch(() => {
        if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'server_error' }));
      });
  });
  return new Promise<typeof server>((resolve) => server.listen(port, host, () => resolve(server)));
}

async function toRequest(req: IncomingMessage, res: ServerResponse): Promise<Request> {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) value.forEach((item) => headers.append(name, item));
    else if (value !== undefined) headers.set(name, value);
  }
  const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
  const chunks: Buffer[] = [];
  if (hasBody) for await (const chunk of req) chunks.push(chunk as Buffer);
  // Per response, not per socket: a client that keeps the connection alive (a proxy, a tunnel) sends
  // many requests over one socket, and a socket listener per request would pile up until it closed.
  const controller = new AbortController();
  res.once('close', () => {
    if (!res.writableFinished) controller.abort();
  });
  return new Request(url, {
    method: req.method,
    headers,
    body: hasBody ? Buffer.concat(chunks) : undefined,
    signal: controller.signal,
  });
}

async function writeResponse(response: Response, res: ServerResponse) {
  res.statusCode = response.status;
  response.headers.forEach((value, name) => res.setHeader(name, value));
  if (!response.body) {
    res.end();
    return;
  }
  res.flushHeaders();
  const body = Readable.fromWeb(response.body as import('node:stream/web').ReadableStream);
  res.on('close', () => body.destroy());
  body.pipe(res);
}

/** Whether the request initializes a host that declares MCP Apps (`io.modelcontextprotocol/ui`). */
async function initializesAppHost(request: Request): Promise<boolean> {
  if (request.method !== 'POST') return false;
  try {
    const body = (await request.clone().json()) as unknown;
    const messages = Array.isArray(body) ? body : [body];
    return messages.some((message) => {
      const m = message as { method?: string; params?: { capabilities?: { extensions?: Record<string, unknown> } } };
      return m?.method === 'initialize' && !!m.params?.capabilities?.extensions?.[MCP_APPS_EXTENSION];
    });
  } catch {
    return false;
  }
}

function isLoopback(url: URL) {
  return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
}
