import { BadRequestException, Body, Controller, Headers, HttpCode, Post, Req } from '@nestjs/common';
import { SepayWebhookService } from '#domain/licensing/sepay-webhook.service.js';
import { Public } from '#infra/auth/public.decorator.js';
import type { SepayTransfer } from '#infra/db/repositories/payment-transfers.repository.js';

const isText = (value: unknown): value is string => typeof value === 'string';
const optionalText = (value: unknown): string | null => (isText(value) && value !== '' ? value : null);

/** The fields processing relies on, checked; anything else SePay sends is kept in `raw` only. */
function sepayTransfer(body: unknown): SepayTransfer {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new BadRequestException('Body must be an object');
  const b = body as Record<string, unknown>;
  if (!Number.isSafeInteger(b.id) || (b.id as number) <= 0)
    throw new BadRequestException('id must be a positive integer');
  if (b.transferType !== 'in' && b.transferType !== 'out')
    throw new BadRequestException('transferType must be in or out');
  if (!Number.isSafeInteger(b.transferAmount) || (b.transferAmount as number) <= 0)
    throw new BadRequestException('transferAmount must be a positive whole number of VND');
  if (!isText(b.transactionDate) || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(b.transactionDate))
    throw new BadRequestException('transactionDate must be YYYY-MM-DD HH:mm:ss');
  if (!isText(b.gateway) || !isText(b.accountNumber) || !isText(b.content))
    throw new BadRequestException('gateway, accountNumber and content are required');
  if (b.code !== null && b.code !== undefined && !isText(b.code))
    throw new BadRequestException('code must be text or null');
  return {
    id: b.id as number,
    gateway: b.gateway,
    transactionDate: b.transactionDate,
    accountNumber: b.accountNumber,
    code: optionalText(b.code),
    content: b.content,
    transferType: b.transferType,
    transferAmount: b.transferAmount as number,
    referenceCode: optionalText(b.referenceCode),
  };
}

/**
 * SePay's transfer notifications (OCT-330). No login: only SePay's HMAC signature over the raw body
 * is trusted, checked before the body is read. The answer must be 200 with exactly
 * `{"success": true}`, or SePay counts the delivery as failed and sends it again.
 */
@Public()
@Controller('v1/billing/sepay')
export class SepayWebhookController {
  constructor(private readonly webhook: SepayWebhookService) {}

  @Post('webhook')
  @HttpCode(200)
  async receive(
    @Req() req: { rawBody?: Buffer },
    @Headers('x-sepay-signature') signature: string | undefined,
    @Headers('x-sepay-timestamp') timestamp: string | undefined,
    @Body() body: unknown,
  ): Promise<{ success: true }> {
    this.webhook.authenticate(req.rawBody, signature, timestamp);
    return this.webhook.receive(sepayTransfer(body), body as Record<string, unknown>);
  }
}
