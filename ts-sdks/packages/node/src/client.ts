import type {
  BalanceReconciliation,
  BalanceSnapshot,
  OrganizationTransactionQuery,
  ProgramEvidence,
  ProgramRules,
  EarnPointsRequest,
  EarnPointsResponse,
  IssuanceBudgetDto,
  OrganizationLicenseDto,
  CreditBalanceSnapshot,
  LoyaltyTransactionPage,
  CreateVoucherRequest,
  UpdateVoucherRequest,
  VoucherDto,
  ClaimVoucherRequest,
  ClaimVoucherResponse,
  FinalizePosRedemptionRequest,
  FinalizePosRedemptionResponse,
  GrantVoucherRequest,
  ReissueVoucherRequest,
  PrepareVoucherUseRequest,
  PrepareVoucherUseResponse,
  PrepareVoucherUsesRequest,
  PrepareVoucherUsesResponse,
  FinalizeVoucherUseRequest,
  RedeemVoucherResponse,
  RedeemVouchersResponse,
  VoucherOwnershipDto,
  ListVoucherRefundPolicyHistoryRequest,
  VoucherRefundPolicyDto,
  VerifyCustomerResponse,
  MemberProfile,
  ReservePosRedemptionRequest,
  ReservePosRedemptionResponse,
  ReverseTransactionRequest,
  ReverseTransactionResponse,
  CancelRedemptionResponse,
  CancelVoucherUseRequest,
  CancelVoucherUseResponse,
  WebhookEndpointDto,
  WebhookDeliveryDto,
  OrganizationWebhookEventPage,
  VoucherBatchActionResponse,
  CreateVoucherBatchResponse,
  ListVoucherBatchesRequest,
  VoucherBatchDetailDto,
  VoucherBatchDto,
  VoucherBatchItem,
  CampaignDto,
  ListCampaignsRequest,
  MembershipProgressDto,
  MembershipSettingsDto,
  SetMembershipLevelInput,
  VoucherTermsEvidence,
  VoucherCopyPage,
  VoucherCopyQuery,
  VoucherOwnershipEvidence,
} from '@octap/contracts';
import type { Transport } from './transports/transport.js';
import { OctaApiError, OctaSdkError, OctaNetworkError, OctaRequestAbortedError } from './errors/index.js';

function toTransportError(err: unknown, signal?: AbortSignal): OctaSdkError {
  return signal?.aborted || (err instanceof Error && err.name === 'AbortError')
    ? new OctaRequestAbortedError(err)
    : new OctaNetworkError(err);
}

export interface RequestOptions {
  organizationId?: string;
  signal?: AbortSignal;
}

/** OctaP's API. Set `baseUrl` only to reach another Core, such as one running locally. */
export const DEFAULT_BASE_URL = 'https://api.octap.biz';

export interface OctaPointClientOptions {
  baseUrl?: string;
  transport?: Transport;
  credentials?: {
    apiKey?: string;
  };
  organizationId?: string;
  fetchFn?: typeof fetch;
}

export class OctaPointClient {
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly defaultOrganizationId?: string;
  private readonly fetchFn: typeof fetch;

  constructor(options: OctaPointClientOptions = {}) {
    let resolvedBaseUrl = options.baseUrl;
    if (!resolvedBaseUrl && options.transport && options.transport.kind === 'rest') {
      resolvedBaseUrl = options.transport.baseUrl;
    }
    this.baseUrl = (resolvedBaseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.apiKey = options.credentials?.apiKey;
    this.defaultOrganizationId = options.organizationId;

    if (options.fetchFn) {
      this.fetchFn = options.fetchFn;
    } else if (options.transport && options.transport.kind === 'rest' && options.transport.fetchFn) {
      this.fetchFn = options.transport.fetchFn;
    } else if (typeof fetch !== 'undefined') {
      this.fetchFn = fetch;
    } else {
      throw new OctaSdkError('Global fetch is not available in this runtime environment.');
    }
  }

  private async request<T>(
    path: string,
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' = 'GET',
    body?: unknown,
    options?: RequestOptions,
    queryParams?: Record<string, string | number | undefined>,
  ): Promise<T> {
    let url = `${this.baseUrl}${path.startsWith('/') ? path : `/${path}`}`;
    if (queryParams) {
      const searchParams = new URLSearchParams();
      for (const [key, value] of Object.entries(queryParams)) {
        if (value !== undefined) {
          searchParams.append(key, String(value));
        }
      }
      const qs = searchParams.toString();
      if (qs) {
        url += `${url.includes('?') ? '&' : '?'}${qs}`;
      }
    }

    const headers: Record<string, string> = {
      accept: 'application/json',
    };

    if (body !== undefined) {
      headers['content-type'] = 'application/json';
    }

    if (this.apiKey) {
      headers['authorization'] = `Bearer ${this.apiKey}`;
    }

    const orgId = options?.organizationId ?? this.defaultOrganizationId;
    if (orgId) {
      headers['x-organization-id'] = orgId;
    }

    let response: Response;
    try {
      response = await this.fetchFn(url, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: options?.signal,
      });
    } catch (err: unknown) {
      throw toTransportError(err, options?.signal);
    }

    let responseData: unknown = null;
    const contentType = response.headers.get('content-type') ?? '';
    try {
      responseData = contentType.includes('application/json') ? await response.json() : await response.text();
    } catch (err: unknown) {
      if (!(err instanceof SyntaxError)) throw toTransportError(err, options?.signal);
    }

    if (!response.ok) {
      throw new OctaApiError(
        response.status,
        response.statusText,
        responseData,
        undefined,
        response.headers.get('retry-after') ?? undefined,
      );
    }

    return responseData as T;
  }

  // ==========================================
  // IDENTITY API
  // ==========================================

  /**
   * Checks the customer token your frontend got from the browser SDK's `getIdToken()`, like Firebase
   * Admin `verifyIdToken`. Writes nothing. Core refuses (401) a token that expired or was issued for
   * another organization than your API key's. `active` is whether reward operations accept the member.
   */
  async verifyCustomer(token: string, options?: RequestOptions): Promise<VerifyCustomerResponse> {
    return this.request<VerifyCustomerResponse>('/v1/identity/verify', 'POST', { idToken: token }, options);
  }

  // ==========================================
  // POINTS & CREDITS API
  // ==========================================

  /**
   * Earn loyalty points for an organization member.
   */
  async earnPoints(request: EarnPointsRequest, options?: RequestOptions): Promise<EarnPointsResponse> {
    return this.request<EarnPointsResponse>('/v1/credits/earn', 'POST', request, options);
  }

  /**
   * Get the credit balance snapshot for a member.
   */
  async getBalance(memberId: string, options?: RequestOptions): Promise<CreditBalanceSnapshot>;
  async getBalance(programId: string, memberId: string, options?: RequestOptions): Promise<BalanceSnapshot>;
  async getBalance(
    arg1: string,
    arg2?: string | RequestOptions,
    options?: RequestOptions,
  ): Promise<CreditBalanceSnapshot | BalanceSnapshot> {
    const programId = typeof arg2 === 'string' ? arg1 : undefined;
    const memberId = typeof arg2 === 'string' ? arg2 : arg1;
    const snapshot = await this.request<CreditBalanceSnapshot>(
      `/v1/credits/members/${encodeURIComponent(memberId)}/balance`,
      'GET',
      undefined,
      typeof arg2 === 'string' ? options : arg2,
      { programId },
    );
    if (programId === undefined) return snapshot;
    return {
      confirmed_balance: String(snapshot.confirmedBalance),
      pending_earn: String(snapshot.pendingEarn),
      pending_redemption: String(snapshot.pendingRedemption),
      as_of_checkpoint: snapshot.asOfCheckpoint ?? '0',
      observed_at: snapshot.observedAt,
      stale: snapshot.stale,
    };
  }

  /** How many more points your program may issue, read live from the chain. */
  async getIssuanceBudget(options?: RequestOptions): Promise<IssuanceBudgetDto> {
    return this.request('/v1/credits/budget', 'GET', undefined, options);
  }

  /**
   * Your organization's license: its plan, until when, what it includes, and how much of each limit
   * is in use. `license` is `null` if the organization has none.
   */
  async getLicense(options?: RequestOptions): Promise<OrganizationLicenseDto> {
    return this.request('/v1/license', 'GET', undefined, options);
  }

  // ==========================================
  // ON-CHAIN EVIDENCE (OCT-334)
  // ==========================================

  /**
   * Your organization's points history, newest first: every member's earns, redemptions and
   * reversals, each confirmed one with its Sui `blockchainDigest` and `confirmedAt`, so you can link
   * a customer to the public proof. Filter by `type`, `status`, `memberId`, `campaignId` (the
   * earns a campaign boosted), `credentialId` (what one API key wrote, revoked keys included) or
   * `receiptReference` (one order number, exact), and
   * by a time window with `from` (included) and `to` (excluded); pass
   * `nextCursor` back as `cursor` for the next page.
   * A cursor stays valid when its row's status changes. With a sandbox key it is the sandbox history:
   * `sandbox_…` digests are nothing on Sui, `credentialId` is a sandbox key, and `campaignId` is a 400.
   */
  async listOrganizationTransactions(
    query: OrganizationTransactionQuery = {},
    options?: RequestOptions,
  ): Promise<LoyaltyTransactionPage> {
    return this.request<LoyaltyTransactionPage>('/v1/credits/transactions', 'GET', undefined, options, {
      limit: query.limit,
      cursor: query.cursor,
      type: query.type,
      status: query.status,
      memberId: query.memberId,
      campaignId: query.campaignId,
      credentialId: query.credentialId,
      receiptReference: query.receiptReference,
      from: query.from,
      to: query.to,
    });
  }

  /**
   * Your program and the policy published for it on Sui (earn rate, expiry), compared with the
   * rules OctaP applies: `policyStatus` is `MATCH` when they agree. Show it to customers as proof
   * that the earn rules are the ones on the public ledger.
   */
  async getProgram(options?: RequestOptions): Promise<ProgramEvidence> {
    return this.request<ProgramEvidence>('/v1/credits/program', 'GET', undefined, options);
  }

  /**
   * Your program's rules over time: the version in force, the changes announced for a later date
   * (a change that gives members less waits the program's notice period), and every version so far.
   * Show `upcoming` to customers as "From <effectiveAt>, …", and `status` while the program closes.
   */
  async getProgramRules(options?: RequestOptions): Promise<ProgramRules> {
    return this.request<ProgramRules>('/v1/credits/program/rules', 'GET', undefined, options);
  }

  /**
   * The organization's campaigns, newest first, archived ones left out. With `{ live: true }`, only
   * those that boost an earn right now: show them at the till and send the pick as `campaignId` on
   * `earnPoints`.
   */
  async listCampaigns(query: ListCampaignsRequest = {}, options?: RequestOptions): Promise<CampaignDto[]> {
    return this.request<CampaignDto[]>('/v1/campaigns', 'GET', undefined, options, {
      live: query.live === undefined ? undefined : String(query.live),
    });
  }

  async getCampaign(campaignId: string, options?: RequestOptions): Promise<CampaignDto> {
    return this.request<CampaignDto>(`/v1/campaigns/${encodeURIComponent(campaignId)}`, 'GET', undefined, options);
  }

  /** The organization's membership levels, lowest first. None while the feature is off. */
  async getMembership(options?: RequestOptions): Promise<MembershipSettingsDto> {
    return this.request<MembershipSettingsDto>('/v1/membership', 'GET', undefined, options);
  }

  /**
   * A member's profile: name, email, status and level, plus the phone number only when the customer
   * shared it with your business. For your server only, for example to email a customer when a
   * `membership.level.changed` webhook says they moved up. `read` scope.
   */
  async getMemberProfile(memberId: string, options?: RequestOptions): Promise<MemberProfile> {
    return this.request<MemberProfile>(`/v1/members/${encodeURIComponent(memberId)}`, 'GET', undefined, options);
  }

  /** A member's level and how far the next one is. */
  async getMemberLevel(memberId: string, options?: RequestOptions): Promise<MembershipProgressDto> {
    return this.request<MembershipProgressDto>(
      `/v1/membership/members/${encodeURIComponent(memberId)}`,
      'GET',
      undefined,
      options,
    );
  }

  /**
   * Sets a member's level, or clears it with `levelId: null`. In own-code mode this is how your level
   * reaches OctaP. While OctaP runs the levels, it counts as set by hand: the rules leave it alone.
   */
  async setMemberLevel(
    memberId: string,
    input: SetMembershipLevelInput,
    options?: RequestOptions,
  ): Promise<MembershipProgressDto> {
    return this.request<MembershipProgressDto>(
      `/v1/membership/members/${encodeURIComponent(memberId)}/level`,
      'PUT',
      input,
      options,
    );
  }

  /**
   * A member's balance as OctaP records it against what their `CreditAccount` on Sui can spend:
   * `MATCH`, `PENDING` (something is still on its way to the chain; ask again shortly), `MISMATCH`, or
   * `UNAVAILABLE` (the chain could not be read). Cached for up to 30 seconds.
   */
  async getBalanceReconciliation(memberId: string, options?: RequestOptions): Promise<BalanceReconciliation> {
    return this.request<BalanceReconciliation>(
      `/v1/credits/members/${encodeURIComponent(memberId)}/reconciliation`,
      'GET',
      undefined,
      options,
    );
  }

  /**
   * The copies members hold of one voucher, newest first: who holds each (their name, never
   * contact details), how they got it (`issuedVia`), the points they paid, the order it was used on,
   * and the Sui transactions that issued and used it (`claimDigest`, `useDigest`, `null` until the
   * chain has them). Filter by `status` (comma-separated) or a `serial` prefix; pass `nextCursor` back
   * as `cursor` for the next page. The catalog's `copyCounts` gives the totals.
   */
  async listVoucherCopies(
    voucherId: string,
    query: VoucherCopyQuery = {},
    options?: RequestOptions,
  ): Promise<VoucherCopyPage> {
    return this.request<VoucherCopyPage>(
      `/v1/rewards/vouchers/${encodeURIComponent(voucherId)}/copies`,
      'GET',
      undefined,
      options,
      { status: query.status, serial: query.serial, limit: query.limit, cursor: query.cursor },
    );
  }

  /**
   * The public record behind a voucher's terms: `published` is the Sui transaction that froze them
   * when the voucher went live (`status` `PENDING`, `CONFIRMED` or `FAILED`, with its `digest` and
   * `confirmedAt`), and `termsObjectId` the Sui object that holds them. `published` is `null` for a
   * voucher that never went live. Link `digest` or `termsObjectId` to a Sui explorer to show a
   * customer the terms nobody can change.
   */
  async getVoucherTermsLedger(voucherId: string, options?: RequestOptions): Promise<VoucherTermsEvidence> {
    return this.request<VoucherTermsEvidence>(
      `/v1/rewards/vouchers/${encodeURIComponent(voucherId)}/ledger`,
      'GET',
      undefined,
      options,
    );
  }

  /**
   * The public record behind one member's voucher: `issued` (the paid claim or the free grant),
   * `used` (its latest use) and `refunded` (the refund of a paid claim), each `null` until it
   * happens, plus the member's `creditAccountId` and the voucher's `termsObjectId` on Sui. A record
   * is `CONFIRMED` only once Sui accepted it, so a customer can check every step themselves.
   */
  async getVoucherOwnershipLedger(
    memberId: string,
    voucherOwnershipId: string,
    options?: RequestOptions,
  ): Promise<VoucherOwnershipEvidence> {
    return this.request<VoucherOwnershipEvidence>(
      `/v1/rewards/members/${encodeURIComponent(memberId)}/vouchers/${encodeURIComponent(voucherOwnershipId)}/ledger`,
      'GET',
      undefined,
      options,
    );
  }

  /** Reserve POS points; return the bytes to the customer's signing session. */
  async reservePosRedemption(
    request: ReservePosRedemptionRequest,
    options?: RequestOptions,
  ): Promise<ReservePosRedemptionResponse> {
    return this.request('/v1/credits/redeem/reserve', 'POST', request, options);
  }

  /** Submit the customer's signature. Cancellation does not undo a submitted transaction. */
  async finalizePosRedemption(
    request: FinalizePosRedemptionRequest,
    options?: RequestOptions,
  ): Promise<FinalizePosRedemptionResponse> {
    return this.request('/v1/credits/redeem/finalize', 'POST', request, options);
  }

  /**
   * Cancel a redemption still waiting for the customer's signature: a checkout redemption or a paid
   * voucher claim, by its `transactionId`. Its points are spendable again at once, a paid claim's
   * voucher goes back to the stock, and `credits.redemption.failed` fires with `CANCELLED`. A 409
   * once the customer has signed: reverse it after it settles instead. Cancelling again answers the
   * same. Left alone, an unsigned hold is still released after 30 minutes.
   */
  async cancelRedemption(transactionId: string, options?: RequestOptions): Promise<CancelRedemptionResponse> {
    return this.request(`/v1/credits/redeem/${encodeURIComponent(transactionId)}/cancel`, 'POST', undefined, options);
  }

  async reverseTransaction(
    request: ReverseTransactionRequest,
    options?: RequestOptions,
  ): Promise<ReverseTransactionResponse> {
    const { transactionId, ...body } = request;
    return this.request(`/v1/credits/transactions/${encodeURIComponent(transactionId)}/reverse`, 'POST', body, options);
  }

  /**
   * One page of a member's loyalty transactions, newest first. `limit` 1–100 (default 25). Pass the
   * returned `nextCursor` as `cursor` for the next page; it is `null` on the last page. `from`
   * (included) and `to` (excluded), ISO 8601 date-times with an offset or Z, keep a time window.
   */
  async listTransactions(
    memberId: string,
    options?: RequestOptions & { limit?: number; cursor?: string; from?: string; to?: string },
  ): Promise<LoyaltyTransactionPage> {
    return this.request<LoyaltyTransactionPage>(
      `/v1/credits/members/${encodeURIComponent(memberId)}/transactions`,
      'GET',
      undefined,
      options,
      { limit: options?.limit, cursor: options?.cursor, from: options?.from, to: options?.to },
    );
  }

  // ==========================================
  // REWARDS & VOUCHERS API
  // ==========================================

  /** The policy the next published voucher takes. A published voucher keeps the one it was published with. */
  async getVoucherRefundPolicy(options?: RequestOptions): Promise<VoucherRefundPolicyDto> {
    return this.request('/v1/rewards/refund-policy', 'GET', undefined, options);
  }

  /**
   * Lists immutable policy versions, newest first. The Owner publishes a new version from the console;
   * no API key can.
   */
  async listVoucherRefundPolicyHistory(
    query: ListVoucherRefundPolicyHistoryRequest = {},
    options?: RequestOptions,
  ): Promise<VoucherRefundPolicyDto[]> {
    return this.request('/v1/rewards/refund-policy/history', 'GET', undefined, options, {
      limit: query.limit,
      beforeVersion: query.beforeVersion,
    });
  }

  /**
   * Create a new voucher definition. A `code` already used in your organization is a 409: if a create
   * timed out or its response was lost, the voucher may exist anyway, so find it with `listVouchers`
   * instead of creating it again.
   */
  async createVoucher(request: CreateVoucherRequest, options?: RequestOptions): Promise<VoucherDto> {
    return this.request<VoucherDto>('/v1/rewards/vouchers', 'POST', request, options);
  }

  /** Edit a reward or set its status to DRAFT, ACTIVE or PAUSED. */
  async updateVoucher(voucherId: string, request: UpdateVoucherRequest, options?: RequestOptions): Promise<VoucherDto> {
    return this.request<VoucherDto>(`/v1/rewards/vouchers/${encodeURIComponent(voucherId)}`, 'PATCH', request, options);
  }

  /**
   * List all vouchers for the organization.
   */
  async listVouchers(options?: RequestOptions): Promise<VoucherDto[]> {
    return this.request<VoucherDto[]>('/v1/rewards/vouchers', 'GET', undefined, options);
  }

  /**
   * Get a specific voucher by its ID.
   */
  async getVoucher(voucherId: string, options?: RequestOptions): Promise<VoucherDto> {
    return this.request<VoucherDto>(`/v1/rewards/vouchers/${encodeURIComponent(voucherId)}`, 'GET', undefined, options);
  }

  /**
   * Creates up to `VOUCHER_BATCH_MAX_ITEMS` vouchers as one DRAFT batch (OCT-303). Each item is
   * checked and written on its own, and `items[i]` of the response says what happened to `items[i]`:
   * `created`, `unchanged` (already there with the same values, so sending the same list again is
   * safe), `conflict` (that `code` holds other values and is kept), `replaced` (a draft of an archived
   * batch now holds these values) or `error`. With `dryRun`, nothing is written: use it to preview.
   * Nothing goes live until `activateVoucherBatch`. `name` labels the batch (up to 120 characters).
   */
  async createVouchers(
    items: VoucherBatchItem[],
    batchOptions: { dryRun?: boolean; name?: string; campaignId?: string } = {},
    options?: RequestOptions,
  ): Promise<CreateVoucherBatchResponse> {
    return this.request<CreateVoucherBatchResponse>(
      '/v1/rewards/voucher-batches',
      'POST',
      {
        items,
        ...(batchOptions.dryRun !== undefined ? { dryRun: batchOptions.dryRun } : {}),
        ...(batchOptions.name !== undefined ? { name: batchOptions.name } : {}),
        ...(batchOptions.campaignId !== undefined ? { campaignId: batchOptions.campaignId } : {}),
      },
      options,
    );
  }

  /** Batches, newest first; archived ones only with `includeArchived`. */
  async listVoucherBatches(
    query: ListVoucherBatchesRequest = {},
    options?: RequestOptions,
  ): Promise<VoucherBatchDto[]> {
    return this.request<VoucherBatchDto[]>('/v1/rewards/voucher-batches', 'GET', undefined, options, {
      includeArchived: query.includeArchived === undefined ? undefined : String(query.includeArchived),
    });
  }

  /** A batch with its vouchers. */
  async getVoucherBatch(batchId: string, options?: RequestOptions): Promise<VoucherBatchDetailDto> {
    return this.request<VoucherBatchDetailDto>(
      `/v1/rewards/voucher-batches/${encodeURIComponent(batchId)}`,
      'GET',
      undefined,
      options,
    );
  }

  /**
   * Activates every DRAFT voucher of the batch: each one starts publishing on-chain, or waits for an
   * Owner when the organization requires approval. A voucher that can't go live stays DRAFT, with a
   * `reason`; one already published or waiting is `skipped`, so calling it again is safe. Publishing
   * is done by a worker a few vouchers at a time, so a large batch takes minutes to be fully live.
   */
  async activateVoucherBatch(batchId: string, options?: RequestOptions): Promise<VoucherBatchActionResponse> {
    return this.request<VoucherBatchActionResponse>(
      `/v1/rewards/voucher-batches/${encodeURIComponent(batchId)}/activate`,
      'POST',
      undefined,
      options,
    );
  }

  /**
   * Pauses every voucher of the batch that is on-chain: members can't claim them any more, and the
   * vouchers they hold stay usable. Drafts and vouchers waiting for approval are `skipped`. Archiving
   * a batch doesn't stop claims; this does.
   */
  async pauseVoucherBatch(batchId: string, options?: RequestOptions): Promise<VoucherBatchActionResponse> {
    return this.request<VoucherBatchActionResponse>(
      `/v1/rewards/voucher-batches/${encodeURIComponent(batchId)}/pause`,
      'POST',
      undefined,
      options,
    );
  }

  /** Resumes every paused voucher of the batch that is published. Resuming needs no approval. */
  async resumeVoucherBatch(batchId: string, options?: RequestOptions): Promise<VoucherBatchActionResponse> {
    return this.request<VoucherBatchActionResponse>(
      `/v1/rewards/voucher-batches/${encodeURIComponent(batchId)}/resume`,
      'POST',
      undefined,
      options,
    );
  }

  /**
   * For a batch you won't use (a wrong file, a cancelled campaign). The batch is hidden and can't be
   * activated again, and each of its vouchers that never went live becomes `ARCHIVED` (one waiting
   * for approval is withdrawn): it can't be edited or go live any more. Live vouchers stay live;
   * pause the batch to stop claims. Importing an archived voucher's code again brings it back as a
   * DRAFT in the new batch. There is no un-archive.
   */
  async archiveVoucherBatch(batchId: string, options?: RequestOptions): Promise<VoucherBatchActionResponse> {
    return this.request<VoucherBatchActionResponse>(
      `/v1/rewards/voucher-batches/${encodeURIComponent(batchId)}/archive`,
      'POST',
      undefined,
      options,
    );
  }

  /**
   * Reserve a voucher; paid claims return customer-signable bytes and remain RESERVED until chain confirmation.
   */
  async claimVoucher(
    voucherId: string,
    request: ClaimVoucherRequest,
    options?: RequestOptions,
  ): Promise<ClaimVoucherResponse> {
    return this.request<ClaimVoucherResponse>(
      `/v1/rewards/vouchers/${encodeURIComponent(voucherId)}/claim`,
      'POST',
      request,
      options,
    );
  }

  /** Read persisted claim state after finalize or asynchronous chain recovery. */
  async getVoucherClaim(ownershipId: string, options?: RequestOptions): Promise<ClaimVoucherResponse> {
    return this.request<ClaimVoucherResponse>(
      `/v1/rewards/claims/${encodeURIComponent(ownershipId)}`,
      'GET',
      undefined,
      options,
    );
  }

  /** The customer signs returned transactionBytes with their zkLogin session; no merchant key is needed by finalize. */
  async finalizeVoucherClaim(
    request: FinalizePosRedemptionRequest,
    options?: RequestOptions,
  ): Promise<FinalizePosRedemptionResponse> {
    return this.request<FinalizePosRedemptionResponse>('/v1/credits/redeem/finalize', 'POST', request, options);
  }

  /**
   * Give a customer a voucher without spending their points. It stays RESERVED until the chain
   * records it; `voucher.granted` reports that.
   */
  async grantVoucher(
    voucherId: string,
    request: GrantVoucherRequest,
    options?: RequestOptions,
  ): Promise<ClaimVoucherResponse> {
    return this.request<ClaimVoucherResponse>(
      `/v1/rewards/vouchers/${encodeURIComponent(voucherId)}/grant`,
      'POST',
      request,
      options,
    );
  }

  /**
   * Give a customer a used voucher's benefit back as a new voucher of the same kind (OCT-263), for
   * example when the booking it paid for was cancelled in time. `voucherOwnershipId` is the used
   * voucher, which stays used. Once per used voucher; not for one whose points were refunded, and a
   * reissued voucher can't be refunded or reissued again. Spends no points and takes no stock. Like a
   * grant, it stays RESERVED until the chain records it; `voucher.granted` reports that, with
   * `reissuedFromOwnershipId`.
   */
  async reissueVoucher(
    voucherOwnershipId: string,
    request: ReissueVoucherRequest,
    options?: RequestOptions,
  ): Promise<ClaimVoucherResponse> {
    return this.request<ClaimVoucherResponse>(
      `/v1/rewards/claims/${encodeURIComponent(voucherOwnershipId)}/reissue`,
      'POST',
      request,
      options,
    );
  }

  /**
   * Ask the customer to use a voucher. Returns bytes for their device to sign: your API key cannot
   * mark a voucher used. Deliver the benefit on the `voucher.redeemed` webhook.
   *
   * Send `serialCodes` (1–5) to use several of one customer's vouchers on one order: they sign once,
   * and the chain marks all of them used or none. Each still gets its own `voucher.redeemed`, sharing
   * the digest and your `orderReference`. Which vouchers combine, and the discount, stay with you.
   */
  async prepareVoucherUse(
    request: PrepareVoucherUseRequest,
    options?: RequestOptions,
  ): Promise<PrepareVoucherUseResponse>;
  async prepareVoucherUse(
    request: PrepareVoucherUsesRequest,
    options?: RequestOptions,
  ): Promise<PrepareVoucherUsesResponse>;
  async prepareVoucherUse(
    request: PrepareVoucherUseRequest | PrepareVoucherUsesRequest,
    options?: RequestOptions,
  ): Promise<PrepareVoucherUseResponse | PrepareVoucherUsesResponse> {
    return this.request('/v1/rewards/vouchers/use', 'POST', request, options);
  }

  /**
   * Cancel a prepared voucher use the customer hasn't signed, by the `idempotencyKey` it was prepared
   * under: its vouchers can be used again at once. A 409 once the customer has signed.
   */
  async cancelVoucherUse(
    request: CancelVoucherUseRequest,
    options?: RequestOptions,
  ): Promise<CancelVoucherUseResponse> {
    return this.request('/v1/rewards/vouchers/use/cancel', 'POST', request, options);
  }

  /**
   * The customer signs the returned bytes with their zkLogin session; finalize needs no merchant key.
   * A use of several vouchers answers `RedeemVouchersResponse`: pass it as the type argument.
   */
  async finalizeVoucherUse<T extends RedeemVouchersResponse = RedeemVoucherResponse>(
    request: FinalizeVoucherUseRequest,
    options?: RequestOptions,
  ): Promise<T> {
    return this.request<T>('/v1/rewards/vouchers/use/finalize', 'POST', request, options);
  }

  /**
   * List all vouchers claimed/owned by a member.
   */
  async listMemberVouchers(memberId: string, options?: RequestOptions): Promise<VoucherOwnershipDto[]> {
    return this.request<VoucherOwnershipDto[]>(
      `/v1/rewards/members/${encodeURIComponent(memberId)}/vouchers`,
      'GET',
      undefined,
      options,
    );
  }

  /**
   * The organization's webhook endpoints, without their secrets. The Owner registers, disables,
   * enables and rotates them from the console; no API key can.
   */
  async listWebhookEndpoints(options?: RequestOptions): Promise<WebhookEndpointDto[]> {
    return this.request('/v1/webhooks/endpoints', 'GET', undefined, options);
  }

  /** Recent deliveries, newest first. The Owner replays a dead-lettered one from the console. */
  async listWebhookDeliveries(options?: RequestOptions): Promise<WebhookDeliveryDto[]> {
    return this.request('/v1/webhooks/deliveries', 'GET', undefined, options);
  }

  /**
   * The organization's webhook events in order, with the `data` their deliveries carry: what your
   * receiver missed while it was down. Pass the last `sequence` you handled as `after`, then each
   * page's `nextAfter` until it is `null`. An event shows a minute after it happens and is kept 30 days. `read` scope.
   */
  async listEvents(
    params: { after?: number; limit?: number } = {},
    options?: RequestOptions,
  ): Promise<OrganizationWebhookEventPage> {
    return this.request('/v1/events', 'GET', undefined, options, { after: params.after, limit: params.limit });
  }
}

/**
 * Convenience factory to instantiate the client.
 */
export function createOctaPointClient(options: OctaPointClientOptions = {}): OctaPointClient {
  return new OctaPointClient(options);
}
