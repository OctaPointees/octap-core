import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  NotFoundException,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type { SignerApproval, SignerDecline } from '@octap/contracts';
import { PosRedemptionService } from '#domain/credits/pos-redemption.service.js';
import { SignerService } from '#domain/identity/signer.service.js';
import { VoucherUseService } from '#domain/rewards/voucher-use.service.js';
import { Public } from '#infra/auth/public.decorator.js';
import { PublicRateLimitGuard } from '#infra/auth/public-rate-limit.guard.js';
import { renderSignerFramePage, signerFramePolicy } from './signer-frame.page.js';

interface PageResponse {
  status(code: number): unknown;
  setHeader(name: string, value: string): unknown;
}

const APPROVE_PATH = '/v1/identity/signer/approve';
const DECLINE_PATH = '/v1/identity/signer/decline';

/**
 * The Core-hosted signing frame (trust.md §9.3). `@Public()`: the browser SDK embeds the page in a
 * store's website, and the page asks Core to approve each signature.
 */
@Public()
@UseGuards(PublicRateLimitGuard)
@Controller('v1/identity/signer')
export class SignerController {
  constructor(
    private readonly signer: SignerService,
    private readonly redemptions: PosRedemptionService,
    private readonly voucherUses: VoucherUseService,
  ) {}

  /** The frame. Only the organization's own websites may embed it; for anyone else, nobody may. */
  @Get()
  @Header('Cache-Control', 'no-store')
  @Header('Content-Type', 'text/html; charset=utf-8')
  @Header('Referrer-Policy', 'no-referrer')
  @Header('X-Content-Type-Options', 'nosniff')
  async page(
    @Query('organizationId') organizationId: unknown,
    @Res({ passthrough: true }) response: PageResponse,
  ): Promise<string> {
    const origins = await this.signer.frameOrigins(organizationId);
    const nonce = randomBytes(18).toString('base64url');
    response.setHeader('Content-Security-Policy', signerFramePolicy(nonce, origins));
    if (!origins.length) {
      response.status(404);
      return '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>OctaP signer</title></head><body></body></html>';
    }
    return renderSignerFramePage(nonce, {
      organizationId: organizationId as string,
      allowedOrigins: origins,
      approvePath: APPROVE_PATH,
      declinePath: DECLINE_PATH,
    });
  }

  @Post('approve')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  approve(
    @Body() body: { organizationId?: unknown; transactionBytes?: unknown; origin?: unknown } | undefined,
  ): Promise<SignerApproval> {
    return this.signer.approve(body?.organizationId, body?.transactionBytes, body?.origin);
  }

  /**
   * The customer pressed Cancel in OctaP's box: what was held for the transaction goes back at once,
   * through the same cancel the store's API uses (`CANCELLED`, by the customer). A 409 when it was
   * already signed; a 404 once it was given back (the cancel forgets the bytes) and for bytes Core
   * didn't prepare for this organization. "By the customer" means through this route: the store's
   * page holds the same bytes and could call it too, which is harmless (the store can cancel anyway)
   * but would be recorded as the customer's Cancel. The domain finds the hold; this layer calls the
   * cancel, which the identity module can't reach (credits and rewards depend on it).
   */
  @Post('decline')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async decline(
    @Body() body: { organizationId?: unknown; transactionBytes?: unknown } | undefined,
  ): Promise<SignerDecline> {
    const hold = await this.signer.declined(body?.organizationId, body?.transactionBytes);
    if (!hold) throw new NotFoundException('There is nothing waiting for the customer here.');
    if (hold.kind === 'REDEMPTION') await this.redemptions.cancel(hold.organizationId, hold.transactionId, 'CUSTOMER');
    else await this.voucherUses.cancel(hold.organizationId, { idempotencyKey: hold.idempotencyKey }, 'CUSTOMER');
    return { status: 'CANCELLED' };
  }
}
