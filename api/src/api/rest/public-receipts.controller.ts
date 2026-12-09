import { Controller, Get, Header, Param, Req, UseGuards } from '@nestjs/common';
import type { TransactionReceipt, VoucherReceipt } from '@octap/contracts';
import { PublicReceiptsService } from '#domain/receipts/public-receipts.service.js';
import { Public } from '#infra/auth/public.decorator.js';
import { PublicRateLimitGuard, rateLimitSubjectForIp } from '#infra/auth/public-rate-limit.guard.js';

/**
 * Public receipts: the page a customer or a business shares, opened with no sign-in. A voucher by
 * its serial (which the customer already holds and the chain never sees), a points change by a
 * signed link, either by the Sui digest that records it. Nothing personal is returned; see
 * `PublicReceiptsService`.
 */
@Public()
@UseGuards(PublicRateLimitGuard)
@Controller('v1/public/receipts')
export class PublicReceiptsController {
  constructor(private readonly receipts: PublicReceiptsService) {}

  @Get('vouchers/:serialCode')
  @Header('Cache-Control', 'no-store')
  @Header('X-Robots-Tag', 'noindex')
  voucher(@Req() req: { ip?: string }, @Param('serialCode') serialCode: string): Promise<VoucherReceipt> {
    return this.receipts.voucher(rateLimitSubjectForIp(req.ip), serialCode);
  }

  @Get('transactions/:token')
  @Header('Cache-Control', 'no-store')
  @Header('X-Robots-Tag', 'noindex')
  transaction(@Req() req: { ip?: string }, @Param('token') token: string): Promise<TransactionReceipt> {
    return this.receipts.transaction(rateLimitSubjectForIp(req.ip), token);
  }

  @Get('chain/:digest')
  @Header('Cache-Control', 'no-store')
  @Header('X-Robots-Tag', 'noindex')
  chain(@Req() req: { ip?: string }, @Param('digest') digest: string): Promise<VoucherReceipt | TransactionReceipt> {
    return this.receipts.chain(rateLimitSubjectForIp(req.ip), digest);
  }
}
