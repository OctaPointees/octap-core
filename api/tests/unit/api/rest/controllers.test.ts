import { describe, expect, it, vi } from 'vitest';
import { ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { CreditsController } from '#api/rest/credits.controller.js';
import { RewardsController } from '#api/rest/rewards.controller.js';
import { CustomerVerificationController, IdentityController } from '#api/rest/identity.controller.js';
import { WebhooksController } from '#api/rest/webhooks.controller.js';
import type { CreditsService } from '#domain/credits/credits.service.js';
import type { EarnService } from '#domain/credits/earn.service.js';
import type { IssuanceBudgetService } from '#domain/credits/issuance-budget.service.js';
import type { ReversalService } from '#domain/credits/reversal.service.js';
import type { PosRedemptionService } from '#domain/credits/pos-redemption.service.js';
import type { RewardsService } from '#domain/rewards/rewards.service.js';
import type { VoucherUseService } from '#domain/rewards/voucher-use.service.js';
import type { RefundPolicyService } from '#domain/rewards/refund-policy.service.js';
import type { IdentityService } from '#domain/identity/identity.service.js';
import type { WebhookEndpointsService } from '#domain/webhooks/webhook-endpoints.service.js';
import type { WebhookDeliveryService } from '#domain/webhooks/webhook-delivery.service.js';
import type { TenantContext } from '#infra/auth/tenant-context.js';
import type { SandboxCreditsService } from '#domain/sandbox/sandbox-credits.service.js';
import type { LedgerEvidenceService } from '#domain/credits/ledger-evidence.service.js';
import type { ProgramRulesService } from '#domain/programs/program-rules.service.js';
import type { SandboxRewardsService } from '#domain/sandbox/sandbox-rewards.service.js';
import { stub } from '../../../helpers/stub.js';
import { POS_BENEFIT } from '../../../helpers/fixtures.js';

const tenant: TenantContext = {
  organizationId: 'org-1',
  credentialId: 'cred-1',
  scopes: ['read', 'write'],
  environment: 'LIVE',
};
const ok = <T>(value: T) => vi.fn(async () => value);
const bad = (promise: Promise<unknown>, message: RegExp) =>
  expect(promise).rejects.toMatchObject({ name: 'BadRequestException', message: expect.stringMatching(message) });

/**
 * Controllers only validate required fields and delegate with the tenant's organization id —
 * routing, guards, and serialization are covered end-to-end in tests/integration/http.
 */
describe('CreditsController', () => {
  function controller(overrides: {
    credits?: Partial<Record<keyof CreditsService, unknown>>;
    earn?: Partial<Record<keyof EarnService, unknown>>;
    reversal?: Partial<Record<keyof ReversalService, unknown>>;
    pos?: Partial<Record<keyof PosRedemptionService, unknown>>;
  }) {
    return new CreditsController(
      stub<CreditsService>(overrides.credits),
      stub<EarnService>(overrides.earn),
      stub<ReversalService>(overrides.reversal),
      stub<PosRedemptionService>(overrides.pos),
      stub<IssuanceBudgetService>(),
      stub<SandboxCreditsService>(),
      stub<LedgerEvidenceService>(),
      stub<ProgramRulesService>(),
    );
  }
  const MEMBER = '11111111-1111-4111-8111-111111111111';
  const body = { organizationEndUserId: MEMBER, pointsAmount: 10, idempotencyKey: 'k', ...POS_BENEFIT };

  it('earn and reserve validate their separate amount contracts', async () => {
    const executeEarn = ok({ transactionId: 'e' });
    const reserve = ok({ transactionId: 'p' });
    const c = controller({ earn: { executeEarn }, pos: { reserve } });
    const earnBody = { organizationEndUserId: MEMBER, purchaseAmount: 100000, idempotencyKey: 'k' };
    expect(await c.earn(tenant, earnBody)).toEqual({ transactionId: 'e' });
    expect(executeEarn).toHaveBeenCalledWith('org-1', earnBody);
    expect(await c.reservePosRedemption(tenant, body)).toEqual({ transactionId: 'p' });
    for (const missing of ['organizationEndUserId', 'purchaseAmount', 'idempotencyKey'] as const) {
      await bad(c.earn(tenant, { ...earnBody, [missing]: undefined } as unknown as typeof earnBody), /are required/);
    }
    for (const missing of ['organizationEndUserId', 'pointsAmount', 'idempotencyKey'] as const) {
      await bad(
        c.reservePosRedemption(tenant, { ...body, [missing]: undefined } as unknown as typeof body),
        /are required/,
      );
    }
    // A member id that isn't a UUID is the caller's mistake, never a database error (OCT-425).
    await bad(c.earn(tenant, { ...earnBody, organizationEndUserId: 'user-1' }), /organizationEndUserId must be a UUID/);
    await bad(c.reservePosRedemption(tenant, { ...body, organizationEndUserId: 'user-1' }), /must be a UUID/);
    await bad(
      c.earn(tenant, { ...earnBody, organizationEndUserId: 42 } as unknown as typeof earnBody),
      /organizationEndUserId must be a UUID/,
    );
  });

  it('finalize needs a digest and signature and is not tenant-scoped', async () => {
    const finalize = ok({ status: 'CONFIRMED' });
    const c = controller({ pos: { finalize } });

    expect(await c.finalizePosRedemption({ digest: 'd', signature: 's' })).toEqual({ status: 'CONFIRMED' });
    expect(finalize).toHaveBeenCalledWith({ digest: 'd', signature: 's' });
    await bad(c.finalizePosRedemption({ digest: '', signature: 's' }), /digest and signature are required/);
    await bad(c.finalizePosRedemption({ digest: 'd', signature: '' }), /digest and signature are required/);
  });

  it('reverse merges the path id into the request and requires key + reason', async () => {
    const reverseTransaction = ok({ reversalTransactionId: 'rv' });
    const c = controller({ reversal: { reverseTransaction } });

    await c.reverseTransaction(tenant, 'tx-1', { idempotencyKey: 'k', reason: 'chargeback' });
    expect(reverseTransaction).toHaveBeenCalledWith(
      'org-1',
      {
        transactionId: 'tx-1',
        idempotencyKey: 'k',
        reason: 'chargeback',
      },
      tenant,
    );
    const withForgedId = { idempotencyKey: 'k', reason: 'chargeback', transactionId: 'tx-other' };
    await c.reverseTransaction(tenant, 'tx-1', withForgedId);
    expect(reverseTransaction).toHaveBeenLastCalledWith('org-1', { ...withForgedId, transactionId: 'tx-1' }, tenant);
    await bad(
      c.reverseTransaction(tenant, 'tx-1', { idempotencyKey: '', reason: 'x' }),
      /idempotencyKey and reason are required/,
    );
    await bad(
      c.reverseTransaction(tenant, 'tx-1', { idempotencyKey: 'k', reason: '' }),
      /idempotencyKey and reason are required/,
    );
  });

  it('balance and transactions read through CreditsService, passing limit and cursor through', async () => {
    const getBalance = ok({ confirmedBalance: 1 });
    const listTransactions = ok({ items: [], nextCursor: null });
    const c = controller({ credits: { getBalance, listTransactions } });

    await c.getBalance(tenant, 'user-1');
    await c.getTransactions(tenant, 'user-1', '10', 'cursor-1');
    await c.getTransactions(tenant, 'user-1');
    expect(getBalance).toHaveBeenCalledWith('org-1', 'user-1', undefined);
    expect(listTransactions.mock.calls).toEqual([
      ['org-1', 'user-1', { limit: '10', cursor: 'cursor-1' }],
      ['org-1', 'user-1', { limit: undefined, cursor: undefined }],
    ]);
  });
});

describe('RewardsController', () => {
  it('validates required fields and delegates every route with the tenant org', async () => {
    const service = {
      createVoucher: ok({ id: 'v-1' }),
      listVouchers: ok([]),
      getVoucher: ok({ id: 'v-1' }),
      claimVoucher: ok({ serialCode: 's' }),
      grantVoucher: ok({ serialCode: 's' }),
      listMemberVouchers: ok([]),
    };
    const useService = {
      prepare: ok({ digest: 'd' }),
      finalize: ok({ status: 'REDEEMED' }),
    };
    const evidence = {
      voucherTerms: ok({ voucherId: 'v-1' }),
      voucherOwnership: ok({ voucherOwnershipId: 'o-1' }),
    };
    const c = new RewardsController(
      stub<RewardsService>(service),
      stub<VoucherUseService>(useService),
      stub<RefundPolicyService>({}),
      stub<LedgerEvidenceService>(evidence),
      stub<SandboxRewardsService>({}),
    );
    const voucher = { code: 'C', title: 'T', discountType: 'PERCENTAGE' as const };

    await c.createVoucher(tenant, voucher);
    await c.listVouchers(tenant);
    await c.getVoucher(tenant, 'v-1');
    await c.claimVoucher(tenant, 'v-1', { organizationEndUserId: 'user-1', idempotencyKey: 'k' });
    await c.grantVoucher(tenant, 'v-1', { organizationEndUserId: 'user-1', idempotencyKey: 'k' });
    await c.prepareVoucherUse(tenant, { serialCode: 's', idempotencyKey: 'k' });
    await c.finalizeVoucherUse({ digest: 'd', signature: 'sig' });
    await c.listMemberVouchers(tenant, 'user-1');
    await c.getVoucherTermsLedger(tenant, 'v-1');
    await c.getVoucherOwnershipLedger(tenant, 'user-1', 'o-1');

    // An API key writes as itself, so the organization's approval rule applies to it (OCT-59).
    expect(service.createVoucher).toHaveBeenCalledWith('org-1', voucher, {
      role: 'CREDENTIAL',
      credentialId: tenant.credentialId,
    });
    expect(service.listVouchers).toHaveBeenCalledWith('org-1');
    expect(service.getVoucher).toHaveBeenCalledWith('org-1', 'v-1');
    expect(service.claimVoucher).toHaveBeenCalledWith('org-1', 'v-1', {
      organizationEndUserId: 'user-1',
      idempotencyKey: 'k',
    });
    expect(service.grantVoucher).toHaveBeenCalledWith('org-1', 'v-1', {
      organizationEndUserId: 'user-1',
      idempotencyKey: 'k',
    });
    expect(useService.prepare).toHaveBeenCalledWith('org-1', { serialCode: 's', idempotencyKey: 'k' });
    expect(useService.finalize).toHaveBeenCalledWith({ digest: 'd', signature: 'sig' });
    // The same ledger evidence as the console's, scoped to the key's organization (OCT-328).
    expect(evidence.voucherTerms).toHaveBeenCalledWith('org-1', 'v-1');
    expect(evidence.voucherOwnership).toHaveBeenCalledWith('org-1', 'user-1', 'o-1');
    expect(service.listMemberVouchers).toHaveBeenCalledWith('org-1', 'user-1');

    await bad(
      c.claimVoucher(tenant, 'v-1', { organizationEndUserId: '', idempotencyKey: 'k' }),
      /organizationEndUserId is required/,
    );
    await bad(c.grantVoucher(tenant, 'v-1', { organizationEndUserId: '', idempotencyKey: 'k' }), /are required/);
    await bad(c.prepareVoucherUse(tenant, { serialCode: '', idempotencyKey: 'k' }), /are required/);
    await bad(c.prepareVoucherUse(tenant, { serialCode: 's', idempotencyKey: '' }), /are required/);
    await bad(c.finalizeVoucherUse({ digest: '', signature: 'sig' }), /digest and signature/);
  });
});

describe('IdentityController', () => {
  it('passes the request id and credential through to the service', async () => {
    const service = { completeSignIn: ok({ customerToken: 't' }) };
    const c = new IdentityController(stub<IdentityService>(service));

    await c.complete({ requestId: 'r', credential: 'jwt' });
    await c.complete(undefined as never);

    expect(service.completeSignIn).toHaveBeenNthCalledWith(1, 'r', 'jwt');
    expect(service.completeSignIn).toHaveBeenNthCalledWith(2, undefined, undefined);
  });

  it('renders a refused sign-in as a page with its status, and lets a server failure through', async () => {
    const status = vi.fn();
    const refused = new IdentityController(
      stub<IdentityService>({
        startSignIn: async () => {
          throw new ForbiddenException('This website is <not> allowed');
        },
      }),
    );
    const page = await refused.page('org-1', 'https://evil.example', 'epk', { status });
    expect(status).toHaveBeenCalledWith(403);
    expect(page).toContain('This website is &#60;not&#62; allowed');

    const down = new IdentityController(
      stub<IdentityService>({
        startSignIn: async () => {
          throw new ServiceUnavailableException('not configured');
        },
      }),
    );
    await expect(down.page('org-1', 'https://shop.example', 'epk', { status })).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });
});

describe('CustomerVerificationController', () => {
  it('takes the organization from the credential, never the body', async () => {
    const service = { verifyCustomer: ok({ memberId: 'm' }) };
    const c = new CustomerVerificationController(stub<IdentityService>(service));

    await c.verify({ ...tenant, organizationId: 'org-from-key' }, {
      idToken: 'jwt',
      organizationId: 'org-from-body',
    } as never);

    expect(service.verifyCustomer).toHaveBeenCalledWith('jwt', 'org-from-key');
    await bad(c.verify(tenant, { idToken: '' }), /idToken is required/);
  });
});

describe('WebhooksController', () => {
  it('only reads, with the tenant org', async () => {
    const endpoints = { list: ok([]) };
    const deliveries = { list: ok([]) };
    const c = new WebhooksController(
      stub<WebhookEndpointsService>(endpoints),
      stub<WebhookDeliveryService>(deliveries),
    );

    await c.listEndpoints(tenant);
    await c.listDeliveries(tenant);

    expect(endpoints.list).toHaveBeenCalledWith('org-1');
    expect(deliveries.list).toHaveBeenCalledWith('org-1');
  });
});
