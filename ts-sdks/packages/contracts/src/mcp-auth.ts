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
