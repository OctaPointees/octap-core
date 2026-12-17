import {
  ConflictException,
  ForbiddenException,
  HttpException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Redis } from 'ioredis';
import type {
  ConsoleIdentity,
  McpConnection,
  McpConnectionList,
  McpConnectionsSignedOut,
  McpTeamConnection,
  McpTeamConnectionList,
  McpTokenIntrospection,
  OrganizationPersona,
} from '@octap/contracts';
import { REDIS_CLIENT } from '#infra/cache/redis.provider.js';
import { GoogleIdentityClient } from '#infra/clients/google/google-identity.client.js';
import { LicensesRepository } from '#infra/db/repositories/licenses.repository.js';
import {
  ConsoleOrganizationsRepository,
  type McpAccessRow,
} from '#infra/db/repositories/console-organizations.repository.js';
import { ConsoleAccessError } from '#infra/db/repositories/console-access.js';
import { currentActor, hasRequestActor, type AuditActor } from '#observability/request-context.js';
import {
  ConsoleUsersRepository,
  GoogleAccountLinkRequiredError,
} from '#infra/db/repositories/console-users.repository.js';

/** Every MCP access token starts with this, so the console guard can tell it from a Google ID token. */
export const MCP_TOKEN_PREFIX = 'octap_mcp_';
export const MCP_SCOPE = 'mcp';
/**
 * Asked for at sign-in, next to `mcp`, by a host that should make changes (OCT-314). The consent page
 * says so, and a token without it stays read-only: the console guard refuses every write.
 */
export const MCP_WRITE_SCOPE = 'mcp:write';
const SUPPORTED_SCOPES = [MCP_SCOPE, MCP_WRITE_SCOPE];
export const AUTHORIZATION_REQUEST_TTL_SECONDS = 600;
export const AUTHORIZATION_CODE_TTL_SECONDS = 60;
export const ACCESS_TOKEN_TTL_SECONDS = 3600;
/** What an Owner's "MCP off" answers, at sign-in and on every use of a token (OCT-437). */
export const MCP_DISABLED_MESSAGE =
  'MCP is turned off for this organization. An Owner can turn it on in the OctaP dashboard.';
/** What an Owner blocking one person from MCP answers that person (OCT-437). */
export const MCP_BLOCKED_MESSAGE =
  'An Owner blocked you from using MCP in this organization. You can still use the OctaP dashboard.';
/** What a write answers when an Owner made MCP read-only for the whole organization (OCT-437). */
export const MCP_READ_ONLY_ORGANIZATION_MESSAGE =
  'An Owner made MCP read-only for this organization: AI apps can read but not make changes. Make the change in the OctaP dashboard, or ask an Owner to allow changes.';
/** What a write answers when an Owner made MCP read-only for this person only (OCT-437). */
export const MCP_READ_ONLY_PERSON_MESSAGE =
  'An Owner made MCP read-only for you in this organization: your AI apps can read but not make changes. Make the change in the OctaP dashboard, or ask an Owner.';
/** Long enough for one assistant turn; revoked as soon as the turn ends. */
export const ASSISTANT_TOKEN_TTL_SECONDS = 600;
/** The client id on assistant tokens, so they can be told apart from an MCP host's. */
export const ASSISTANT_CLIENT_ID = 'octap-dashboard-assistant';
const CLIENT_ID_PREFIX = 'mcpc_';
const MAX_REDIRECT_URIS = 5;
const MAX_URL_LENGTH = 2048;
const BLOCKED_SCHEMES = new Set(['javascript:', 'data:', 'file:', 'vbscript:', 'blob:', 'about:']);

/** An OAuth error answered as `{ error, error_description }` JSON (RFC 6749 §5.2, RFC 7591 §3.2.2). */
export class OAuthProtocolError extends HttpException {
  constructor(error: string, description: string, status = 400) {
    super({ error, error_description: description }, status);
    // The body stays the OAuth JSON; the message is what logs and tests read.
    this.message = description;
  }
}

export interface RegisteredClient {
  clientId: string;
  clientName: string;
  redirectUris: string[];
}

export interface AuthorizationParams {
  response_type?: unknown;
  client_id?: unknown;
  redirect_uri?: unknown;
  code_challenge?: unknown;
  code_challenge_method?: unknown;
  state?: unknown;
  scope?: unknown;
  resource?: unknown;
}

/** What the sign-in page needs to show and to carry back. */
export interface PendingAuthorizationView {
  requestId: string;
  clientName: string;
  redirectHost: string;
  googleClientId: string;
  /** The host asked for `mcp:write`: the page says it can make changes. */
  canWrite: boolean;
}

export type AuthorizationStep =
  | { redirectTo: string }
  | { organizations: Array<{ organizationId: string; name: string; persona: OrganizationPersona }> };

interface PendingAuthorization {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state: string | null;
  resource: string;
  /** `[mcp]`, or `[mcp, mcp:write]` when the host asked to make changes. */
  scopes: string[];
  /** Set once Google sign-in succeeded and the user still has to pick an organization. */
  userId?: string;
}

interface Grant {
  clientId: string;
  userId: string;
  organizationId: string;
  persona: OrganizationPersona;
  resource: string;
  /** Missing on a record written before OCT-314: read-only. */
  scopes?: string[];
}

interface AuthorizationCodeRecord extends Grant {
  redirectUri: string;
  codeChallenge: string;
}

/**
 * Why a connection ended, in its `mcp.signed_out` audit row (OCT-437): the user signed it
 * out (`SELF`), an Owner did (`OWNER`), MCP was turned off (`MCP_OFF`), the person was blocked
 * (`BLOCKED`), the AI app revoked it (`HOST`), or the person lost the membership or persona
 * (`ACCESS_LOST`). A token that simply expires leaves no row.
 */
export type McpSignOutReason = 'SELF' | 'OWNER' | 'MCP_OFF' | 'BLOCKED' | 'HOST' | 'ACCESS_LOST';

interface AccessTokenRecord extends Grant {
  expiresAt: number;
  /** Milliseconds since the epoch. Absent on tokens issued before OCT-305. */
  issuedAtMs?: number;
}

/**
 * Why the settings keep `mcp:write` from a token (OCT-437): an Owner made MCP read-only for the
 * organization, or for this person. Signing in again would not change it, whether the host asked
 * for `mcp:write` before or after the Owner's change.
 */
export type McpReadOnlyReason = 'ORGANIZATION' | 'PERSON';

export interface McpAuthenticatedIdentity {
  identity: ConsoleIdentity;
  token: McpTokenIntrospection;
  /** Set when the settings allow no writes for this token; `null` when only the host's sign-in decides. */
  readOnlyBecause: McpReadOnlyReason | null;
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const random = () => randomBytes(32).toString('base64url');
const asString = (value: unknown) => (typeof value === 'string' && value.length > 0 ? value : undefined);

/**
 * OAuth 2.1 authorization server for MCP hosts (OCT-293): dynamic client registration, the
 * authorization-code flow with PKCE (S256 only) behind the console's Google sign-in, and short-lived
 * opaque access tokens bound to one user, one organization and that user's persona there.
 *
 * Client ids are self-contained and HMAC-signed, so registration needs no storage. Pending
 * authorizations, codes and tokens live in Redis under hashed keys with their TTL; a lost Redis only
 * means signing in again. A token is never a session: every use rechecks the membership.
 */
@Injectable()
export class McpOAuthService {
  private readonly logger = new Logger(McpOAuthService.name);

  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly google: GoogleIdentityClient,
    private readonly users: ConsoleUsersRepository,
    private readonly licenses: LicensesRepository,
    private readonly organizations: ConsoleOrganizationsRepository,
  ) {}

  /** RFC 8414 metadata. The issuer is the Core origin MCP hosts reach. */
  metadata() {
    const issuer = this.issuer();
    return {
      issuer,
      authorization_endpoint: `${issuer}/oauth/authorize`,
      token_endpoint: `${issuer}/oauth/token`,
      registration_endpoint: `${issuer}/oauth/register`,
      revocation_endpoint: `${issuer}/oauth/revoke`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      revocation_endpoint_auth_methods_supported: ['none'],
      scopes_supported: SUPPORTED_SCOPES,
    };
  }

  /** RFC 7591 registration of a public client. Nothing is stored: the client id carries its own redirect URIs. */
  register(body: unknown) {
    const input = (body ?? {}) as Record<string, unknown>;
    const redirectUris = input.redirect_uris;
    if (
      !Array.isArray(redirectUris) ||
      redirectUris.length === 0 ||
      redirectUris.length > MAX_REDIRECT_URIS ||
      !redirectUris.every((uri) => typeof uri === 'string' && isAllowedRedirectUri(uri))
    )
      throw new OAuthProtocolError(
        'invalid_redirect_uri',
        `redirect_uris must list 1-${MAX_REDIRECT_URIS} https, loopback http or app-scheme URLs without fragments`,
      );
    const method = input.token_endpoint_auth_method ?? 'none';
    if (method !== 'none')
      throw new OAuthProtocolError('invalid_client_metadata', 'Only public clients (token_endpoint_auth_method none)');
    const grantTypes = input.grant_types ?? ['authorization_code'];
    if (!Array.isArray(grantTypes) || !grantTypes.includes('authorization_code'))
      throw new OAuthProtocolError('invalid_client_metadata', 'grant_types must include authorization_code');
    const clientName =
      typeof input.client_name === 'string' && input.client_name.trim()
        ? input.client_name.trim().slice(0, 100)
        : 'MCP client';
    const payload = Buffer.from(JSON.stringify({ n: clientName, r: redirectUris })).toString('base64url');
    const clientId = `${CLIENT_ID_PREFIX}${payload}.${this.sign(payload)}`;
    return {
      client_id: clientId,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: clientName,
      redirect_uris: redirectUris as string[],
      grant_types: ['authorization_code'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    };
  }

  /** Validates `GET /oauth/authorize` and holds it until the user signs in. */
  async startAuthorization(params: AuthorizationParams): Promise<PendingAuthorizationView> {
    const client = this.client(params.client_id);
    const redirectUri = asString(params.redirect_uri);
    if (!client || !redirectUri || !client.redirectUris.includes(redirectUri))
      throw new OAuthProtocolError('invalid_request', 'Unknown client_id or a redirect_uri it did not register');
    if (params.response_type !== 'code')
      throw new OAuthProtocolError('unsupported_response_type', 'response_type must be code');
    const codeChallenge = asString(params.code_challenge);
    if (!codeChallenge || !/^[A-Za-z0-9_-]{43,128}$/.test(codeChallenge) || params.code_challenge_method !== 'S256')
      throw new OAuthProtocolError(
        'invalid_request',
        'PKCE is required: code_challenge with code_challenge_method S256',
      );
    const requested = asString(params.scope)?.split(' ').filter(Boolean) ?? [];
    if (!requested.every((value) => SUPPORTED_SCOPES.includes(value)))
      throw new OAuthProtocolError('invalid_scope', `Only the ${SUPPORTED_SCOPES.join(' and ')} scopes are supported`);
    // Reading is always granted; writing only when asked for.
    const scopes = requested.includes(MCP_WRITE_SCOPE) ? [MCP_SCOPE, MCP_WRITE_SCOPE] : [MCP_SCOPE];
    // RFC 8707, required by the MCP spec: without it the token is bound to no MCP server, so any
    // server would accept it.
    const resource = asString(params.resource);
    if (!resource || !isHttpUrl(resource))
      throw new OAuthProtocolError(
        'invalid_target',
        'resource is required: the absolute http(s) URL of the MCP server',
      );
    const state = asString(params.state) ?? null;
    if (state && state.length > 1024) throw new OAuthProtocolError('invalid_request', 'state is too long');

    const requestId = random();
    const pending: PendingAuthorization = {
      clientId: client.clientId,
      redirectUri,
      codeChallenge,
      state,
      resource,
      scopes,
    };
    await this.redis.set(
      this.key('request', requestId),
      JSON.stringify(pending),
      'EX',
      AUTHORIZATION_REQUEST_TTL_SECONDS,
    );
    return {
      requestId,
      clientName: client.clientName,
      redirectHost: describeRedirect(redirectUri),
      googleClientId: this.googleClientId(),
      canWrite: scopes.includes(MCP_WRITE_SCOPE),
    };
  }

  /**
   * The sign-in page posts the Google ID token here. The token must carry the request id as its
   * nonce, so a Google token minted for anything else (the console itself, another request) is refused.
   * A read-only host is connected at once when the user has one organization. A host that asked for
   * `mcp:write` always goes on to the organization step, even with one organization: that is where the
   * user chooses whether it may make changes (`chooseOrganization`).
   */
  async completeGoogleSignIn(requestId: unknown, credential: unknown): Promise<AuthorizationStep> {
    const id = asString(requestId);
    const pending = id ? await this.pending(id) : null;
    if (!id || !pending || pending.userId)
      throw new NotFoundException('This sign-in expired. Start again from your MCP client.');
    if (typeof credential !== 'string') throw new UnauthorizedException('A Google sign-in is required');
    const google = await this.google.verify(credential);
    if (!google.nonce || !safeEqual(google.nonce, id))
      throw new UnauthorizedException('This Google sign-in was not made for this request. Start again.');
    let user;
    try {
      user = await this.users.resolveGoogleUser(google);
    } catch (error) {
      if (error instanceof GoogleAccountLinkRequiredError)
        throw new ConflictException('An existing account requires administrator-assisted Google linking');
      throw error;
    }
    const organizations = await this.users.memberships(user.id);
    if (organizations.length === 0)
      throw new UnauthorizedException('This Google account is not an Owner or Developer of any active organization.');
    const asksWrite = pending.scopes?.includes(MCP_WRITE_SCOPE) === true;
    if (organizations.length === 1 && !asksWrite) return this.issueCode(id, pending, user.id, organizations[0]);
    await this.redis.set(
      this.key('request', id),
      JSON.stringify({ ...pending, userId: user.id }),
      'EX',
      AUTHORIZATION_REQUEST_TTL_SECONDS,
    );
    return {
      organizations: organizations.map(({ organizationId, name, persona }) => ({ organizationId, name, persona })),
    };
  }

  /**
   * The user picked one of their organizations after signing in. `allowWrite` is their own choice on
   * that step: a host that asked for `mcp:write` gets it only when the user ticked it; otherwise the
   * connection is read-only.
   */
  async chooseOrganization(
    requestId: unknown,
    organizationId: unknown,
    allowWrite?: unknown,
  ): Promise<AuthorizationStep> {
    const id = asString(requestId);
    const found = id ? await this.pending(id) : null;
    if (!id || !found?.userId) throw new NotFoundException('This sign-in expired. Start again from your MCP client.');
    const pending = allowWrite === true ? found : { ...found, scopes: [MCP_SCOPE] };
    const organization = (await this.users.memberships(found.userId)).find(
      (candidate) => candidate.organizationId === organizationId,
    );
    if (!organization) throw new UnauthorizedException('You are not an Owner or Developer of that organization.');
    return this.issueCode(id, pending, found.userId, organization);
  }

  /** `POST /oauth/token`: exchanges a code once, checking client, redirect URI, PKCE and resource. */
  async exchangeCode(body: unknown) {
    const input = (body ?? {}) as Record<string, unknown>;
    if (input.grant_type !== 'authorization_code')
      throw new OAuthProtocolError('unsupported_grant_type', 'Only authorization_code is supported');
    const code = asString(input.code);
    const verifier = asString(input.code_verifier);
    if (!code || !verifier || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier))
      throw new OAuthProtocolError('invalid_request', 'code and a valid code_verifier are required');
    // GETDEL: a code works once, even when two exchanges race.
    const raw = await this.redis.getdel(this.key('code', hash(code)));
    if (!raw)
      throw new OAuthProtocolError('invalid_grant', 'The authorization code is invalid, expired or already used');
    const record = JSON.parse(raw) as AuthorizationCodeRecord;
    const resource = asString(input.resource) ?? null;
    if (
      input.client_id !== record.clientId ||
      input.redirect_uri !== record.redirectUri ||
      !safeEqual(createHash('sha256').update(verifier).digest('base64url'), record.codeChallenge) ||
      (resource !== null && resource !== record.resource)
    )
      throw new OAuthProtocolError(
        'invalid_grant',
        'The code does not match this client, redirect_uri, verifier or resource',
      );

    const token = `${MCP_TOKEN_PREFIX}${random()}`;
    const issuedAtMs = Date.now();
    const expiresAt = Math.floor(issuedAtMs / 1000) + ACCESS_TOKEN_TTL_SECONDS;
    const scopes = grantedScopes(record);
    const stored: AccessTokenRecord = {
      clientId: record.clientId,
      userId: record.userId,
      organizationId: record.organizationId,
      persona: record.persona,
      resource: record.resource,
      scopes,
      expiresAt,
      issuedAtMs,
    };
    const tokenHash = hash(token);
    // The sign-in's lasting trace, before the token exists: no audit row, no token.
    await this.organizations.recordMcpAudit(record.organizationId, [
      {
        organizationId: record.organizationId,
        action: 'mcp.signed_in',
        targetType: 'mcp_connection',
        targetId: this.connectionId(tokenHash),
        changes: { client: this.clientName(record.clientId), canWrite: scopes.includes(MCP_WRITE_SCOPE) },
        actor: { type: 'USER', id: record.userId },
      },
    ]);
    const userKey = this.userKey(record.userId);
    const organizationKey = this.organizationKey(record.organizationId);
    // The user's index of live connections (OCT-305) and the organization's (OCT-437): the token's
    // hash, scored by its expiry. Each set lives as long as its newest token.
    await this.redis
      .multi()
      .set(this.key('token', tokenHash), JSON.stringify(stored), 'EX', ACCESS_TOKEN_TTL_SECONDS)
      .zadd(userKey, expiresAt, tokenHash)
      .expire(userKey, ACCESS_TOKEN_TTL_SECONDS)
      .zadd(organizationKey, expiresAt, tokenHash)
      .expire(organizationKey, ACCESS_TOKEN_TTL_SECONDS)
      .exec();
    return {
      access_token: token,
      token_type: 'Bearer',
      expires_in: ACCESS_TOKEN_TTL_SECONDS,
      scope: scopes.join(' '),
    };
  }

  /**
   * A token for the dashboard assistant (OCT-308), issued by Core itself instead of through the
   * browser flow. It is the same record as any MCP token, so introspection, the console guard and the
   * MCP server treat it the same way: one organization, the user's persona there, rechecked on every
   * use. It lives only for one assistant turn. It has `mcp:write` (OCT-422) so the assistant can
   * prepare a change, but never make one: the console guard refuses its confirmations, and only the
   * user's own Confirm in the chat, signed in with Google, applies what it prepared.
   */
  async issueAssistantToken(grant: {
    userId: string;
    organizationId: string;
    persona: OrganizationPersona;
    resource: string;
  }): Promise<string> {
    const token = `${MCP_TOKEN_PREFIX}${random()}`;
    const stored: AccessTokenRecord = {
      ...grant,
      clientId: ASSISTANT_CLIENT_ID,
      scopes: [MCP_SCOPE, MCP_WRITE_SCOPE],
      expiresAt: Math.floor(Date.now() / 1000) + ASSISTANT_TOKEN_TTL_SECONDS,
    };
    await this.redis.set(this.key('token', hash(token)), JSON.stringify(stored), 'EX', ASSISTANT_TOKEN_TTL_SECONDS);
    return token;
  }

  /** RFC 7009: always succeeds, whether or not the token existed. */
  async revoke(body: unknown) {
    const token = asString((body as Record<string, unknown> | undefined)?.token);
    if (token?.startsWith(MCP_TOKEN_PREFIX)) {
      // RFC 7009 answers success whatever happens: a failed audit row is logged, not returned.
      await this.dropToken(hash(token), undefined, 'HOST').catch((error: unknown) =>
        this.logger.error(
          `Could not record an MCP sign-out: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
    }
    return {};
  }

  /**
   * The MCP hosts signed in as this user (OCT-305), newest sign-in first, optionally of one
   * organization. A connection whose user lost the membership or persona is ended here too, as
   * `authenticate` would on its next use. Dashboard assistant tokens are Core's own, for one turn,
   * and are never listed.
   */
  async listConnections(userId: string, organizationId?: string): Promise<McpConnectionList> {
    const live = await this.liveTokens(userId);
    const memberships = live.length ? await this.users.memberships(userId) : [];
    const settings = await this.settingsOf(
      live.map(({ record }) => record.organizationId),
      userId,
    );
    const rows: Array<{ signedInMs: number; item: McpConnection }> = [];
    for (const { tokenHash, record } of live) {
      const organization = memberships.find(
        (candidate) => candidate.organizationId === record.organizationId && candidate.persona === record.persona,
      );
      if (!organization || !usable(settings.get(record.organizationId))) {
        await this.dropToken(
          tokenHash,
          userId,
          organization ? endReason(settings.get(record.organizationId)) : 'ACCESS_LOST',
        );
        continue;
      }
      if (organizationId !== undefined && record.organizationId !== organizationId) continue;
      // A token from before OCT-305 has no sign-in time: its expiry minus the token lifetime.
      const signedInMs = record.issuedAtMs ?? (record.expiresAt - ACCESS_TOKEN_TTL_SECONDS) * 1000;
      rows.push({
        signedInMs,
        item: {
          id: this.connectionId(tokenHash),
          clientName: this.clientName(record.clientId),
          organization: { id: organization.organizationId, name: organization.name },
          persona: record.persona,
          canMakeChanges: grantedScopes(record, settings.get(record.organizationId)).includes(MCP_WRITE_SCOPE),
          signedInAt: new Date(signedInMs).toISOString(),
          expiresAt: new Date(record.expiresAt * 1000).toISOString(),
        },
      });
    }
    rows.sort((a, b) => b.signedInMs - a.signedInMs);
    return { items: rows.map((row) => row.item) };
  }

  /**
   * Every live MCP connection in the organization, whoever signed in (OCT-437). Owner only. A
   * connection whose user lost the membership or persona is ended here, as `authenticate` would.
   * Connections from before OCT-437 aren't in the organization's index; they expire within the hour.
   */
  async listOrganizationConnections(ownerId: string, organizationId: string): Promise<McpTeamConnectionList> {
    await this.requireOwner(ownerId, organizationId);
    const live = await this.liveTokensOf(
      this.organizationKey(organizationId),
      (record) => record.organizationId === organizationId,
    );
    const people = new Map<
      string,
      { label: string | null; personas: OrganizationPersona[]; settings: McpAccessRow | null }
    >();
    for (const userId of new Set(live.map(({ record }) => record.userId))) {
      const user = await this.users.findById(userId);
      const personas = user
        ? (await this.users.memberships(userId))
            .filter((candidate) => candidate.organizationId === organizationId)
            .map((candidate) => candidate.persona)
        : [];
      const settings = await this.organizations.mcpAccess(organizationId, userId);
      people.set(userId, { label: user ? user.fullName || user.email : null, personas, settings });
    }
    const rows: Array<{ signedInMs: number; item: McpTeamConnection }> = [];
    for (const { tokenHash, record } of live) {
      const person = people.get(record.userId);
      if (!person?.personas.includes(record.persona) || !usable(person.settings)) {
        await this.dropToken(
          tokenHash,
          undefined,
          person?.personas.includes(record.persona) ? endReason(person.settings) : 'ACCESS_LOST',
        );
        continue;
      }
      const signedInMs = record.issuedAtMs ?? (record.expiresAt - ACCESS_TOKEN_TTL_SECONDS) * 1000;
      rows.push({
        signedInMs,
        item: {
          id: this.connectionId(tokenHash),
          clientName: this.clientName(record.clientId),
          user: { id: record.userId, label: person.label },
          persona: record.persona,
          canMakeChanges: grantedScopes(record, person.settings).includes(MCP_WRITE_SCOPE),
          signedInAt: new Date(signedInMs).toISOString(),
          expiresAt: new Date(record.expiresAt * 1000).toISOString(),
        },
      });
    }
    rows.sort((a, b) => b.signedInMs - a.signedInMs);
    return { items: rows.map((row) => row.item) };
  }

  /** An Owner signs out one connection in their organization, anyone's. An ended one is a 404. */
  async signOutOrganizationConnection(ownerId: string, organizationId: string, connectionId: string): Promise<void> {
    await this.requireOwner(ownerId, organizationId);
    const match = (
      await this.liveTokensOf(
        this.organizationKey(organizationId),
        (record) => record.organizationId === organizationId,
      )
    ).find(({ tokenHash }) => safeEqual(this.connectionId(tokenHash), connectionId));
    if (!match) throw new NotFoundException('No such MCP connection. It may have ended already.');
    await this.dropToken(match.tokenHash, match.record.userId, 'OWNER');
  }

  /**
   * Ends every indexed connection to the organization: an Owner turned MCP off (OCT-437). Returns how
   * many. Tokens issued before the organization index are refused by `authenticate` instead.
   */
  async signOutOrganization(organizationId: string): Promise<number> {
    const key = this.organizationKey(organizationId);
    const live = await this.liveTokensOf(key, (record) => record.organizationId === organizationId);
    for (const { tokenHash, record } of live) await this.dropToken(tokenHash, record.userId, 'MCP_OFF');
    await this.redis.del(key);
    return live.length;
  }

  /** Ends one person's connections to the organization: an Owner blocked them (OCT-437). Returns how many. */
  async signOutPerson(organizationId: string, userId: string): Promise<number> {
    const live = await this.liveTokens(userId);
    const mine = live.filter(({ record }) => record.organizationId === organizationId);
    for (const { tokenHash } of mine) await this.dropToken(tokenHash, userId, 'BLOCKED');
    return mine.length;
  }

  /** How many live connections each person has in the organization, for the Owner's People list. */
  async connectionCounts(organizationId: string): Promise<Map<string, number>> {
    const live = await this.liveTokensOf(
      this.organizationKey(organizationId),
      (record) => record.organizationId === organizationId,
    );
    const counts = new Map<string, number>();
    for (const { record } of live) counts.set(record.userId, (counts.get(record.userId) ?? 0) + 1);
    return counts;
  }

  /** The name to show for an OAuth client id: the dashboard assistant's own, or what the host registered. */
  clientNameOf(clientId: string): string {
    return clientId === ASSISTANT_CLIENT_ID ? 'Dashboard assistant' : this.clientName(clientId);
  }

  /** Throws 403 unless the user is the active Owner of the active organization. */
  private async requireOwner(userId: string, organizationId: string) {
    try {
      await this.organizations.withOwnerAccess(userId, organizationId, async () => undefined);
    } catch (error) {
      if (error instanceof ConsoleAccessError)
        throw new ForbiddenException('Only the active Owner of an active organization can manage its MCP connections');
      throw error;
    }
  }

  /** Each organization's MCP settings and the user's own access there, once per organization. */
  private async settingsOf(organizationIds: string[], userId: string): Promise<Map<string, McpAccessRow | null>> {
    const settings = new Map<string, McpAccessRow | null>();
    for (const id of new Set(organizationIds)) settings.set(id, await this.organizations.mcpAccess(id, userId));
    return settings;
  }

  /** Signs out one of the user's connections. Another user's id, or an ended one, is a 404. */
  async signOutConnection(userId: string, connectionId: string): Promise<void> {
    const match = (await this.liveTokens(userId)).find(({ tokenHash }) =>
      safeEqual(this.connectionId(tokenHash), connectionId),
    );
    if (!match) throw new NotFoundException('No such MCP connection. It may have ended already.');
    await this.dropToken(match.tokenHash, userId, 'SELF');
  }

  /** Signs out every connection of the user; the hosts must sign in again. */
  async signOutAllConnections(userId: string): Promise<McpConnectionsSignedOut> {
    const live = await this.liveTokens(userId);
    for (const { tokenHash } of live) await this.dropToken(tokenHash, userId, 'SELF');
    await this.redis.del(this.userKey(userId));
    return { signedOut: live.length };
  }

  /**
   * The user's indexed tokens that still exist and haven't expired. Prunes the index of the rest:
   * expired ones by score, revoked or vanished ones by their missing token key.
   */
  private liveTokens(userId: string): Promise<Array<{ tokenHash: string; record: AccessTokenRecord }>> {
    return this.liveTokensOf(this.userKey(userId), (record) => record.userId === userId);
  }

  /** `liveTokens` for any index: a user's or an organization's (OCT-437). */
  private async liveTokensOf(
    indexKey: string,
    belongs: (record: AccessTokenRecord) => boolean,
  ): Promise<Array<{ tokenHash: string; record: AccessTokenRecord }>> {
    const now = Math.floor(Date.now() / 1000);
    await this.redis.zremrangebyscore(indexKey, '-inf', String(now));
    const hashes = await this.redis.zrange(indexKey, '0', '-1');
    if (hashes.length === 0) return [];
    const raws = await this.redis.mget(hashes.map((tokenHash) => this.key('token', tokenHash)));
    const live: Array<{ tokenHash: string; record: AccessTokenRecord }> = [];
    const gone: string[] = [];
    hashes.forEach((tokenHash, index) => {
      const raw = raws[index];
      const record = raw ? (JSON.parse(raw) as AccessTokenRecord) : null;
      if (record && belongs(record) && record.expiresAt > now) live.push({ tokenHash, record });
      else gone.push(tokenHash);
    });
    if (gone.length) await this.redis.zrem(indexKey, ...gone);
    return live;
  }

  /**
   * Ends a token: deletes it and removes it from its user's and its organization's index. A token
   * that was still there leaves a `mcp.signed_out` audit row saying why (OCT-437), except
   * the dashboard assistant's, which last one turn and are Core's own. The actor is the request's
   * caller (the user, or the Owner who signed them out), or the person when there is none (a revoke).
   */
  private async dropToken(tokenHash: string, userId: string | undefined, reason: McpSignOutReason): Promise<void> {
    const raw = await this.redis.getdel(this.key('token', tokenHash));
    const record = raw ? (JSON.parse(raw) as AccessTokenRecord) : undefined;
    const owner = userId ?? record?.userId;
    if (owner) await this.redis.zrem(this.userKey(owner), tokenHash);
    if (!record) return;
    await this.redis.zrem(this.organizationKey(record.organizationId), tokenHash);
    if (record.clientId === ASSISTANT_CLIENT_ID) return;
    const actor: AuditActor = hasRequestActor() ? currentActor() : { type: 'USER', id: record.userId };
    await this.organizations.recordMcpAudit(record.organizationId, [
      {
        organizationId: record.organizationId,
        action: 'mcp.signed_out',
        targetType: 'mcp_connection',
        targetId: this.connectionId(tokenHash),
        changes: { client: this.clientName(record.clientId), userId: record.userId, reason },
        actor,
      },
    ]);
  }

  /** An opaque id for a connection: never the token's hash, which is its Redis key. */
  private connectionId(tokenHash: string) {
    return createHmac('sha256', this.signingKey()).update(`mcp-connection:${tokenHash}`).digest('base64url');
  }

  /** The name the host registered with; a generic one if the client id no longer verifies. */
  private clientName(clientId: string) {
    return this.client(clientId)?.clientName ?? 'MCP client';
  }

  /**
   * Resolves an MCP access token to the console identity it acts as. The identity lists only the
   * bound organization. A user who lost that membership or changed persona loses the token too.
   */
  async authenticate(token: string): Promise<McpAuthenticatedIdentity> {
    const raw = token.startsWith(MCP_TOKEN_PREFIX) ? await this.redis.get(this.key('token', hash(token))) : null;
    const record = raw ? (JSON.parse(raw) as AccessTokenRecord) : null;
    if (!record || record.expiresAt <= Math.floor(Date.now() / 1000))
      throw new UnauthorizedException('The MCP access token is invalid or expired. Sign in again.');
    const user = await this.users.findById(record.userId);
    const organization = user
      ? (await this.users.memberships(user.id)).find(
          (candidate) => candidate.organizationId === record.organizationId && candidate.persona === record.persona,
        )
      : undefined;
    if (!user || !organization) {
      await this.dropToken(hash(token), record.userId, 'ACCESS_LOST');
      throw new UnauthorizedException('Your access to this organization changed. Sign in again.');
    }
    // Checked on every use, so a license that loses the feature stops the tokens already out
    // (OCT-329). The dashboard assistant's tokens need the assistant, not MCP for outside hosts.
    await this.licenses.requireFeature(
      record.organizationId,
      record.clientId === ASSISTANT_CLIENT_ID ? 'assistant' : 'mcp',
    );
    // The Owner's MCP settings (OCT-437), also on every use: "off" ends the token, "read only" takes
    // `mcp:write` away from it. The dashboard assistant is Core's own and follows neither.
    // The person's own access (OCT-437) too: "blocked" ends their token, "read only" takes the write.
    let settings: McpAccessRow | undefined;
    if (record.clientId !== ASSISTANT_CLIENT_ID) {
      settings = (await this.organizations.mcpAccess(record.organizationId, record.userId)) ?? undefined;
      if (!usable(settings)) {
        await this.dropToken(hash(token), record.userId, endReason(settings));
        throw new ForbiddenException(refusal(settings));
      }
    }
    return {
      identity: {
        user: {
          id: user.id,
          email: user.email,
          fullName: user.fullName,
          avatarUrl: user.avatarUrl,
          systemRole: user.systemRole,
        },
        organizations: [organization],
        // An MCP token acts in one active organization; a suspended one ends it above.
        suspendedOrganizations: [],
        archivedOrganizations: [],
        expiresAt: new Date(record.expiresAt * 1000).toISOString(),
      },
      token: {
        active: true,
        clientId: record.clientId,
        scopes: grantedScopes(record, settings),
        userId: user.id,
        organizationId: record.organizationId,
        persona: record.persona,
        resource: record.resource,
        expiresAt: record.expiresAt,
      },
      readOnlyBecause: readOnlyReason(settings),
    };
  }

  private async issueCode(
    requestId: string,
    pending: PendingAuthorization,
    userId: string,
    organization: ConsoleIdentity['organizations'][number],
  ): Promise<AuthorizationStep> {
    // Only an organization whose license includes MCP gets a code (OCT-329), before it is spent.
    await this.licenses.requireFeature(organization.organizationId, 'mcp');
    // The Owner's MCP settings (OCT-437): off refuses the organization, read only drops `mcp:write`.
    // So does the person's own access: blocked refuses them, read only drops `mcp:write`.
    const settings = await this.organizations.mcpAccess(organization.organizationId, userId);
    if (!usable(settings)) throw new ForbiddenException(refusal(settings));
    // Single use: a pending request issues at most one code.
    if ((await this.redis.del(this.key('request', requestId))) === 0)
      throw new NotFoundException('This sign-in expired. Start again from your MCP client.');
    const code = random();
    const record: AuthorizationCodeRecord = {
      clientId: pending.clientId,
      redirectUri: pending.redirectUri,
      codeChallenge: pending.codeChallenge,
      userId,
      organizationId: organization.organizationId,
      persona: organization.persona,
      resource: pending.resource,
      scopes: writable(settings) ? pending.scopes : [MCP_SCOPE],
    };
    await this.redis.set(this.key('code', hash(code)), JSON.stringify(record), 'EX', AUTHORIZATION_CODE_TTL_SECONDS);
    const redirect = new URL(pending.redirectUri);
    redirect.searchParams.set('code', code);
    if (pending.state) redirect.searchParams.set('state', pending.state);
    redirect.searchParams.set('iss', this.issuer());
    return { redirectTo: redirect.toString() };
  }

  private async pending(requestId: string): Promise<PendingAuthorization | null> {
    const raw = await this.redis.get(this.key('request', requestId));
    return raw ? (JSON.parse(raw) as PendingAuthorization) : null;
  }

  private client(clientId: unknown): RegisteredClient | null {
    const value = asString(clientId);
    if (!value?.startsWith(CLIENT_ID_PREFIX) || value.length > 8192) return null;
    const [payload, signature, extra] = value.slice(CLIENT_ID_PREFIX.length).split('.');
    if (!payload || !signature || extra !== undefined || !safeEqual(signature, this.sign(payload))) return null;
    try {
      const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { n: string; r: string[] };
      return { clientId: value, clientName: decoded.n, redirectUris: decoded.r };
    } catch {
      return null;
    }
  }

  private sign(payload: string) {
    return createHmac('sha256', this.signingKey()).update(`mcp-client:${payload}`).digest('base64url');
  }

  private key(kind: 'request' | 'code' | 'token', id: string) {
    return `mcp-oauth:${kind}:${id}`;
  }

  /** A user's live connections (OCT-305): token hashes scored by their expiry. */
  private userKey(userId: string) {
    return `mcp-oauth:user:${userId}`;
  }

  /** An organization's live connections (OCT-437), like `userKey`. */
  private organizationKey(organizationId: string) {
    return `mcp-oauth:org:${organizationId}`;
  }

  private issuer() {
    const issuer = process.env.MCP_OAUTH_ISSUER_URL?.trim().replace(/\/+$/, '');
    if (!issuer) throw new ServiceUnavailableException('MCP sign-in is not configured');
    return issuer;
  }

  private signingKey() {
    const key = process.env.MCP_OAUTH_SIGNING_KEY?.trim();
    if (!key) throw new ServiceUnavailableException('MCP sign-in is not configured');
    return Buffer.from(key, 'base64');
  }

  private googleClientId() {
    const clientId = process.env.CONSOLE_GOOGLE_CLIENT_ID?.trim();
    if (!clientId) throw new ServiceUnavailableException('Console Google sign-in is not configured');
    return clientId;
  }
}

/**
 * A record's scopes; one written before OCT-314 has none and is read-only. An organization whose
 * Owner turned MCP writes off, or a person the Owner made read-only (OCT-437), is read-only.
 */
function grantedScopes(record: Grant, settings?: McpAccessRow | null): string[] {
  return record.scopes?.includes(MCP_WRITE_SCOPE) && writable(settings, true)
    ? [MCP_SCOPE, MCP_WRITE_SCOPE]
    : [MCP_SCOPE];
}

/** MCP may be used: the organization has it on and hasn't blocked the person (OCT-437). */
function usable(settings: McpAccessRow | null | undefined): settings is McpAccessRow {
  return Boolean(settings?.enabled) && settings?.person !== 'BLOCKED';
}

/** Changes are allowed by both the organization and the person's own access. Unknown: `fallback`. */
function writable(settings: McpAccessRow | null | undefined, fallback = false): boolean {
  if (!settings) return fallback;
  return settings.writesEnabled && settings.person === 'ALLOWED';
}

/** Why the settings take `mcp:write` away: the organization's read only first, then the person's. */
function readOnlyReason(settings: McpAccessRow | null | undefined): McpReadOnlyReason | null {
  if (!settings || writable(settings)) return null;
  return settings.writesEnabled ? 'PERSON' : 'ORGANIZATION';
}

/** Why `usable` said no: MCP off for everyone, or this person blocked. */
function refusal(settings: McpAccessRow | null | undefined): string {
  return settings?.enabled && settings.person === 'BLOCKED' ? MCP_BLOCKED_MESSAGE : MCP_DISABLED_MESSAGE;
}

/** Why a connection the settings refuse ends: MCP off for everyone, or this person blocked. */
function endReason(settings: McpAccessRow | null | undefined): McpSignOutReason {
  return settings?.enabled && settings.person === 'BLOCKED' ? 'BLOCKED' : 'MCP_OFF';
}

function safeEqual(a: string, b: string) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function isHttpUrl(value: string) {
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:') && value.length <= MAX_URL_LENGTH;
  } catch {
    return false;
  }
}

/** https anywhere, http only on loopback, or a native app's private scheme; never a fragment. */
export function isAllowedRedirectUri(value: string) {
  if (value.length > MAX_URL_LENGTH) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.hash || BLOCKED_SCHEMES.has(url.protocol)) return false;
  if (url.protocol === 'https:') return true;
  if (url.protocol === 'http:') return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  return /^[a-z][a-z0-9+.-]*:$/.test(url.protocol);
}

function describeRedirect(redirectUri: string) {
  const url = new URL(redirectUri);
  return url.host || url.protocol.replace(/:$/, '');
}
