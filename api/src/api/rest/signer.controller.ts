import { Body, Controller, Get, Header, HttpCode, Post, Query, Res, UseGuards } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type { SignerApproval } from '@octap/contracts';
import { SignerService } from '#domain/identity/signer.service.js';
import { Public } from '#infra/auth/public.decorator.js';
import { PublicRateLimitGuard } from '#infra/auth/public-rate-limit.guard.js';
import { renderSignerFramePage, signerFramePolicy } from './signer-frame.page.js';

interface PageResponse {
  status(code: number): unknown;
  setHeader(name: string, value: string): unknown;
}

const APPROVE_PATH = '/v1/identity/signer/approve';

/**
 * The Core-hosted signing frame (trust.md §9.3). `@Public()`: the browser SDK embeds the page in a
 * store's website, and the page asks Core to approve each signature.
 */
@Public()
@UseGuards(PublicRateLimitGuard)
@Controller('v1/identity/signer')
export class SignerController {
  constructor(private readonly signer: SignerService) {}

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
}
