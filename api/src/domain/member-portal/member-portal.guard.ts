import { type CanActivate, type ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { readMemberPortalToken } from '#domain/identity/member-portal-token.js';
import { signingKey } from '#domain/identity/member-portal-sign-in.service.js';
import { MemberPortalRepository } from '#infra/db/repositories/member-portal.repository.js';

export interface MemberPortalRequest {
  headers: Record<string, string | string[] | undefined>;
  memberPortal?: { endUserId: string };
}

const signInAgain = () => new UnauthorizedException('Sign in to see your points and vouchers');

/**
 * Only a member portal session opens `/v1/me/*`: a shop's console session, API key or customer
 * token never does, and the customer it names must still exist and be active.
 */
@Injectable()
export class MemberPortalGuard implements CanActivate {
  constructor(private readonly repo: MemberPortalRepository) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<MemberPortalRequest>();
    const header = request.headers.authorization;
    const match = typeof header === 'string' ? /^Bearer (\S+)$/.exec(header) : null;
    if (!match) throw signInAgain();
    const claims = readMemberPortalToken(signingKey(), match[1]);
    if (!claims || !(await this.repo.activeCustomer(claims.sub))) throw signInAgain();
    request.memberPortal = { endUserId: claims.sub };
    return true;
  }
}
