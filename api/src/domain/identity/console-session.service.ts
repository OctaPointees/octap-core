import { createHash, randomBytes } from 'node:crypto';
import { Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import type { Redis } from 'ioredis';
import type { ConsoleIdentity } from '@octap/contracts';
import { REDIS_CLIENT } from '#infra/cache/redis.provider.js';
import { ConsoleUsersRepository } from '#infra/db/repositories/console-users.repository.js';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
/** Without activity for this long, a session ends. Renewed by every request it makes. */
export const consoleSessionIdleMs = () => Number(process.env.CONSOLE_SESSION_IDLE_MINUTES ?? 120) * MINUTE_MS;
/** However active it is, a session ends this long after sign-in: then Google is asked again. */
export const consoleSessionMaxMs = () => Number(process.env.CONSOLE_SESSION_MAX_HOURS ?? 24 * 7) * HOUR_MS;

interface SessionRecord {
  userId: string;
  /** Ms since the epoch: the absolute end, whatever the activity. */
  endsAt: number;
}

export interface CreatedConsoleSession {
  /** The cookie's value. Never stored: Redis holds only its hash. */
  id: string;
  /** Ms: how long the cookie may live, the session's absolute lifetime. */
  maxAgeMs: number;
  identity: ConsoleIdentity;
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const SIGNED_OUT = 'You are signed out. Sign in again.';

/**
 * Console sessions (OCT-432): Core trades the Google ID token for one at sign-in, so a reload or a
 * new tab doesn't need Google again. A session is an opaque random id in an `HttpOnly` cookie; Redis
 * holds its hash, the user and the absolute end, and expires it after `CONSOLE_SESSION_IDLE_MINUTES`
 * without a request. Redis being disposable only means signing in again.
 *
 * The identity is rebuilt from the database on every request, as for an MCP token: a removed
 * membership, a suspended organization or a new system role applies to the next request.
 */
@Injectable()
export class ConsoleSessionService {
  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly users: ConsoleUsersRepository,
  ) {}

  /** A new session for a user whose Google ID token Core just verified. */
  async create(identity: ConsoleIdentity): Promise<CreatedConsoleSession> {
    const id = randomBytes(32).toString('base64url');
    const maxAgeMs = consoleSessionMaxMs();
    const now = Date.now();
    const record: SessionRecord = { userId: identity.user.id, endsAt: now + maxAgeMs };
    const ttl = Math.min(consoleSessionIdleMs(), maxAgeMs);
    await this.redis.set(this.key(id), JSON.stringify(record), 'PX', ttl);
    return { id, maxAgeMs, identity: { ...identity, expiresAt: new Date(now + ttl).toISOString() } };
  }

  /**
   * The signed-in user behind a session id, renewed for another idle period. 401 when the session
   * ended, was signed out, or its user no longer exists.
   */
  async authenticate(id: string): Promise<ConsoleIdentity> {
    const key = this.key(id);
    const raw = id ? await this.redis.get(key) : null;
    const record = raw ? (JSON.parse(raw) as SessionRecord) : null;
    const remaining = record ? record.endsAt - Date.now() : 0;
    if (!record || remaining <= 0) {
      if (record) await this.redis.del(key);
      throw new UnauthorizedException(SIGNED_OUT);
    }
    const user = await this.users.findById(record.userId);
    if (!user) {
      await this.redis.del(key);
      throw new UnauthorizedException(SIGNED_OUT);
    }
    const ttl = Math.min(consoleSessionIdleMs(), remaining);
    // A session signed out between the read and here stays signed out: XX renews only an existing key.
    await this.redis.set(key, raw!, 'PX', ttl, 'XX');
    return {
      user: {
        id: user.id,
        email: user.email,
        fullName: user.fullName,
        avatarUrl: user.avatarUrl,
        systemRole: user.systemRole,
      },
      organizations: await this.users.memberships(user.id),
      suspendedOrganizations: await this.users.suspendedMemberships(user.id),
      archivedOrganizations: await this.users.archivedMemberships(user.id),
      expiresAt: new Date(Date.now() + ttl).toISOString(),
    };
  }

  /** Signs the session out. Unknown or ended ids are fine: the outcome is the same. */
  async end(id: string): Promise<void> {
    if (id) await this.redis.del(this.key(id));
  }

  private key(id: string) {
    return `console-session:${hash(id)}`;
  }
}
