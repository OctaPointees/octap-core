import { describe, expect, it } from 'vitest';
import { ForbiddenException } from '@nestjs/common';
import type { ConsoleIdentity, OrganizationVerificationStatus } from '@octap/contracts';
import { verificationAllows, verificationNeeded } from '#domain/identity/verification-required.js';
import { requireVerified } from '#api/rest/console-access.guard.js';

const ORG = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const base = `/v1/console/organizations/${ORG}`;

describe('verificationAllows', () => {
  const cases: [string, string, boolean][] = [
    ['GET', base, true],
    ['GET', `${base}/`, true],
    ['PATCH', base, false],
    ['GET', `${base}/verification`, true],
    ['PUT', `${base}/verification/consents`, true],
    ['POST', `${base}/verification/identity`, true],
    ['POST', `${base}/verification/certificate`, true],
    ['POST', `${base}/verification/challenge`, true],
    ['POST', `${base}/Verification/Attempts/`, true],
    ['GET', `${base}/closure`, true],
    ['POST', `${base}/closure/cancel`, true],
    ['GET', `${base}/founder-change`, true],
    ['POST', `${base}/founder-change`, true],
    ['POST', `${base}/founder-change/objection`, true],
    ['POST', `${base}/founder-change/cancel`, true],
    ['GET', `${base}/staff`, true],
    ['PATCH', `${base}/staff/${ORG}`, false],
    ['GET', `${base}/change-requests`, false],
    ['GET', `${base}/members`, false],
    ['POST', `${base}/api-credentials`, false],
    ['GET', `${base}/verification-code`, false],
    ['POST', `${base}/verification-code`, true],
    ['POST', `${base}/change-requests`, false],
    ['GET', `${base}/closure`, true],
    ['POST', `${base}/closure/cancel`, true],
    ['POST', `${base}/closure/other`, false],
    ['GET', `${base}/founder-change`, true],
    ['POST', `${base}/founder-change`, true],
    ['POST', `${base}/founder-change/objection`, true],
    ['POST', `${base}/founder-change/cancel`, true],
    ['POST', `${base}/founder-change/approve`, false],
    ['GET', `${base}x/members`, true],
    ['GET', '/v1/console/me', true],
    ['GET', '/v1/platform/verifications', true],
  ];

  for (const status of ['NOT_VERIFIED', 'IN_REVIEW', 'REJECTED'] as OrganizationVerificationStatus[])
    it.each(cases)(`${status}: %s %s → %s`, (method, path, allowed) => {
      expect(verificationAllows(status, method, path, ORG)).toBe(allowed);
    });

  it('lets a closing request through, and no other change request', () => {
    for (const status of ['NOT_VERIFIED', 'IN_REVIEW', 'REJECTED'] as OrganizationVerificationStatus[]) {
      const ask = (body: unknown) => verificationAllows(status, 'POST', `${base}/change-requests`, ORG, body);
      expect(ask({ requestType: 'DEACTIVATE', confirmation: 'shop' })).toBe(true);
      for (const requestType of ['UPDATE_IDENTITY', 'PROVISION_PROGRAM', 'BUDGET_TOP_UP', undefined])
        expect(ask({ requestType })).toBe(false);
      expect(ask(null)).toBe(false);
      expect(ask('DEACTIVATE')).toBe(false);
    }
  });

  it('lets a change request through only to close the organization', () => {
    const path = `${base}/change-requests`;
    const allows = (body?: unknown) => verificationAllows('NOT_VERIFIED', 'POST', path, ORG, body);
    expect(allows({ requestType: 'DEACTIVATE' })).toBe(true);
    for (const body of [undefined, null, {}, { requestType: 'PROVISION_PROGRAM' }, { requestType: ['DEACTIVATE'] }])
      expect(allows(body)).toBe(false);
  });

  it('lets every request through once the organization is verified', () => {
    for (const [method, path] of cases) expect(verificationAllows('VERIFIED', method, path, ORG)).toBe(true);
  });

  it('says what to do for each status', () => {
    expect(verificationNeeded('NOT_VERIFIED')).toMatch(/Owner must verify/);
    expect(verificationNeeded('IN_REVIEW')).toMatch(/reviewing/);
    expect(verificationNeeded('REJECTED')).toMatch(/Contact OctaP/);
  });
});

describe('requireVerified', () => {
  const identity = (verificationStatus: OrganizationVerificationStatus, persona = 'BUSINESS_OWNER') =>
    ({
      user: { id: 'u' },
      organizations: [{ organizationId: ORG, persona, verificationStatus }],
    }) as unknown as ConsoleIdentity;
  const request = (method: string, path: string, organizationId: string | undefined = ORG) => ({
    method,
    path,
    params: organizationId === undefined ? {} : { organizationId },
  });
  const on = () => true;

  it('refuses a console request to an unverified organization with VERIFICATION_REQUIRED', () => {
    for (const persona of ['BUSINESS_OWNER', 'BUSINESS_DEVELOPER']) {
      let thrown: unknown;
      try {
        requireVerified(request('GET', `${base}/members`), identity('NOT_VERIFIED', persona), on);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(ForbiddenException);
      expect((thrown as ForbiddenException).getResponse()).toMatchObject({
        statusCode: 403,
        code: 'VERIFICATION_REQUIRED',
        verificationStatus: 'NOT_VERIFIED',
      });
    }
  });

  it('refuses an organization waiting for OctaP too', () => {
    expect(() => requireVerified(request('GET', `${base}/members`), identity('IN_REVIEW'), on)).toThrow(
      ForbiddenException,
    );
  });

  it('lets the verification itself through', () => {
    expect(() =>
      requireVerified(request('POST', `${base}/verification/challenge`), identity('NOT_VERIFIED'), on),
    ).not.toThrow();
  });

  it('reads the request body, so closing goes through and a program request does not', () => {
    const post = (requestType: string) => ({ ...request('POST', `${base}/change-requests`), body: { requestType } });
    expect(() => requireVerified(post('DEACTIVATE') as never, identity('NOT_VERIFIED'), on)).not.toThrow();
    expect(() => requireVerified(post('BUDGET_TOP_UP') as never, identity('NOT_VERIFIED'), on)).toThrow(
      ForbiddenException,
    );
  });

  it("leaves someone outside the organization to the route's own refusal", () => {
    const other = '11111111-2222-4333-8444-555555555555';
    expect(() =>
      requireVerified(
        request('GET', `/v1/console/organizations/${other}/members`, other),
        identity('NOT_VERIFIED'),
        on,
      ),
    ).not.toThrow();
  });

  it('blocks nothing where eKYC is not set up, or on routes without an organization', () => {
    expect(() =>
      requireVerified(request('GET', `${base}/members`), identity('NOT_VERIFIED'), () => false),
    ).not.toThrow();
    expect(() =>
      requireVerified(request('GET', '/v1/console/me', undefined), identity('NOT_VERIFIED'), on),
    ).not.toThrow();
  });
});
