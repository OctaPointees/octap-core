import type { OrganizationPersona } from './system-users.js';

/**
 * `GET /v1/console/mcp/token`: what an MCP access token is bound to, for the MCP server (an OAuth
 * resource server) to check on every request. Answered only for a live token; any other is a 401.
 */
export interface McpTokenIntrospection {
  active: true;
  /** The MCP host's OAuth client id from dynamic registration. */
  clientId: string;
  scopes: string[];
  userId: string;
  /** The one organization this token can read. */
  organizationId: string;
  /** The user's persona in that organization when the token was issued; Core rechecks it per request. */
  persona: OrganizationPersona;
  /** The RFC 8707 resource (the MCP server URL) the token was issued for. */
  resource: string;
  /** Expiry in seconds since the epoch. */
  expiresAt: number;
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
