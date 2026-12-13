import type { OrganizationPersona } from './system-users.js';

/**
 * `GET /v1/console/mcp/token`: what an MCP access token is bound to, for the MCP server (an OAuth
 * resource server) to check on every request. Answered only for a live token; any other is a 401.
 */
export interface McpTokenIntrospection {
  active: true;
  /** The MCP host's OAuth client id from dynamic registration. */
  clientId: string;
  /** `mcp` (read), plus `mcp:write` when the user allowed changes at sign-in (OCT-314). */
  scopes: string[];
  userId: string;
  /** The one organization this token can reach. */
  organizationId: string;
  /** The user's persona in that organization when the token was issued; Core rechecks it per request. */
  persona: OrganizationPersona;
  /** The RFC 8707 resource (the MCP server URL) the token was issued for. */
  resource: string;
  /** Expiry in seconds since the epoch. */
  expiresAt: number;
}

/**
 * `POST /v1/console/organizations/:organizationId/mcp/confirmations` (OCT-314), with an MCP token that
 * has `mcp:write`: a change to show the user before making it. Nothing changes yet.
 */
export interface McpConfirmationInput {
  method: 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  /** A console route of the token's organization, e.g. `/v1/console/organizations/<id>/vouchers`. */
  path: string;
  /** The JSON body to send; `{}` when the route takes none. */
  body?: Record<string, unknown>;
  /** What the change does, in words the user confirms (1-1000 characters). */
  summary: string;
}

/**
 * A prepared change. It is shown with `summary`, and only once the user agrees, `method path` is sent with
 * exactly `body` and the confirmation header: `X-Mcp-Confirmation: <confirmationId>` from the MCP host that
 * prepared it, or `X-Assistant-Confirmation: <confirmationId>` from the console, signed in with Google, when
 * the user pressed Confirm on a change the dashboard assistant prepared (OCT-422). The id works once, for that
 * request and user only, until `expiresAt` (5 minutes). A retry of the same request with the same id returns
 * the first answer instead of making the change again.
 */
export interface McpConfirmation {
  confirmationId: string;
  method: McpConfirmationInput['method'];
  path: string;
  body: Record<string, unknown>;
  summary: string;
  expiresAt: string;
}

/**
 * One MCP host signed in as the current user (OCT-305): `GET /v1/console/mcp/connections`. Never the
 * token or its hash. Connections from before OCT-305 aren't listed until they expire (within an hour).
 */
export interface McpConnection {
  /** Opaque; pass it to `DELETE /v1/console/mcp/connections/{connectionId}` to sign the host out. */
  id: string;
  /** The name the host registered with, e.g. "Claude Code". Chosen by the host, so shown as given. */
  clientName: string;
  organization: { id: string; name: string };
  persona: OrganizationPersona;
  /** Whether the connection may make changes (`mcp:write`), not only read. */
  canMakeChanges: boolean;
  /** ISO 8601. */
  signedInAt: string;
  /** ISO 8601. The host has to sign in again after this. */
  expiresAt: string;
}

/** Newest sign-in first. `?organizationId=` lists only one organization's connections. */
export interface McpConnectionList {
  items: McpConnection[];
}

/** `DELETE /v1/console/mcp/connections` (all of the user's) or `…/{connectionId}` (one): how many were signed out. */
export interface McpConnectionsSignedOut {
  signedOut: number;
}

export interface McpConnectionListQuery {
  /** Only this organization's connections. */
  organizationId?: string;
}

/**
 * Whether MCP hosts may use the organization (OCT-437):
 * `GET`/`PUT /v1/console/organizations/{organizationId}/mcp-settings`. Owners change them, never with
 * an MCP token. The dashboard assistant is Core's own and ignores both.
 */
export interface McpSettings {
  /** Off: sign-in refuses the organization, and every connection to it is signed out. */
  enabled: boolean;
  /** Off: every connection is read-only; tokens already out lose `mcp:write` on their next use. */
  writesEnabled: boolean;
  /** The caller's own MCP access here, which an Owner sets for each person (`McpPersonAccess`). */
  yourAccess: McpPersonAccess;
}

/** `PUT …/mcp-settings`: one or both. */
export interface McpSettingsInput {
  enabled?: boolean;
  writesEnabled?: boolean;
}

/** Only the organization's own settings change through `PUT mcp-settings`. */
export type McpOrganizationSettings = Omit<McpSettings, 'yourAccess'>;

/** `McpSettings` after a change, and how many connections the change signed out. */
export interface McpSettingsUpdated extends McpSettings {
  signedOut: number;
}

/**
 * One live MCP connection in an organization, whoever signed in (OCT-437):
 * `GET /v1/console/organizations/{organizationId}/mcp/connections`, Owner only.
 */
export interface McpTeamConnection extends Omit<McpConnection, 'organization'> {
  user: { id: string; label: string | null };
}

export interface McpTeamConnectionList {
  items: McpTeamConnection[];
}

/**
 * One person's own MCP access in an organization (OCT-437), on top of the organization's settings:
 * the stricter one applies. `BLOCKED` refuses their MCP sign-in and ends their connections at once;
 * `READ_ONLY` takes `mcp:write` from them. Neither touches their dashboard access.
 */
export type McpPersonAccess = 'ALLOWED' | 'READ_ONLY' | 'BLOCKED';

export const MCP_PERSON_ACCESS: readonly McpPersonAccess[] = ['ALLOWED', 'READ_ONLY', 'BLOCKED'];

/**
 * A team member who could use MCP (an active Owner or Business Developer), with their MCP access
 * and how many connections they have open: `GET /v1/console/organizations/{organizationId}/mcp/people`,
 * Owner only.
 */
export interface McpPerson {
  user: { id: string; label: string };
  persona: OrganizationPersona;
  access: McpPersonAccess;
  connections: number;
}

export interface McpPeopleList {
  items: McpPerson[];
}

/** `PUT /v1/console/organizations/{organizationId}/mcp/people/{userId}`, Owner only, not for themselves. */
export interface McpPersonAccessInput {
  access: McpPersonAccess;
}

/** The person's access after a change, and how many of their connections it signed out. */
export interface McpPersonAccessUpdated {
  access: McpPersonAccess;
  signedOut: number;
}
