import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { PaymentTransferDetailDto, PaymentTransferPage, PaymentTransferStatus } from '@octap/contracts';
import { PaymentTransferAdminService } from '#domain/licensing/payment-transfer-admin.service.js';
import { Public } from '#infra/auth/public.decorator.js';
import { ConsoleAccessGuard, PlatformAdminOnly, type ConsoleRequest } from './console-access.guard.js';
import type {
  IgnorePaymentTransferBodyDto,
  PaymentTransferListQueryDto,
  PayPaymentTransferBodyDto,
  RefundPaymentTransferBodyDto,
} from '../dto/licensing.dto.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATUSES: readonly PaymentTransferStatus[] = ['RECEIVED', 'MATCHED', 'UNMATCHED', 'IGNORED', 'REFUNDED'];
const MAX_REASON = 500;

/** The body as an object with only `allowed` fields. */
function bodyOf(body: unknown, allowed: string[]): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new BadRequestException('Body must be an object');
  const unknown = Object.keys(body).filter((key) => !allowed.includes(key));
  if (unknown.length) throw new BadRequestException(`Unknown field: ${unknown.join(', ')}`);
  return body as Record<string, unknown>;
}

/** Every action needs a reason: it is what the record of the decision says. */
function reasonOf(body: Record<string, unknown>): string {
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  if (!reason) throw new BadRequestException('reason is required: say why');
  if (reason.length > MAX_REASON) throw new BadRequestException(`reason is at most ${MAX_REASON} characters`);
  return reason;
}

/**
 * The transfers SePay reported, for the System Admin (OCT-330 part 3): the ones that didn't match
 * an order wait here to be paid by hand, refunded or set aside, each with a reason.
 */
@Public()
@UseGuards(ConsoleAccessGuard)
@PlatformAdminOnly()
@Controller('v1/platform/payment-transfers')
export class PlatformPaymentTransfersController {
  constructor(private readonly transfers: PaymentTransferAdminService) {}

  /** Newest first. `status` defaults to `UNMATCHED`; `ALL` lists every one. */
  @Get()
  @Header('Cache-Control', 'no-store')
  list(@Query() query: PaymentTransferListQueryDto): Promise<PaymentTransferPage> {
    const raw = query as Record<string, unknown>;
    const unknown = Object.keys(raw).filter((key) => !['status', 'cursor', 'limit'].includes(key));
    if (unknown.length) throw new BadRequestException(`Unknown query parameter: ${unknown.join(', ')}`);
    const status = (raw.status ?? 'UNMATCHED') as string;
    if (status !== 'ALL' && !STATUSES.includes(status as PaymentTransferStatus))
      throw new BadRequestException(`status must be ALL or one of ${STATUSES.join(', ')}`);
    const cursor = raw.cursor as string | undefined;
    if (cursor !== undefined && !UUID.test(cursor)) throw new BadRequestException('cursor must be a transfer id');
    const limit = raw.limit === undefined ? 50 : Number(raw.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100)
      throw new BadRequestException('limit must be a whole number from 1 to 100');
    return this.transfers.list({
      status: status === 'ALL' ? undefined : (status as PaymentTransferStatus),
      cursor,
      limit,
    });
  }

  /** One transfer, with SePay's payload and every action taken on it. */
  @Get(':transferId')
  @Header('Cache-Control', 'no-store')
  get(@Param('transferId', ParseUUIDPipe) transferId: string): Promise<PaymentTransferDetailDto> {
    return this.transfers.get(transferId);
  }

  /** Pays an order with an UNMATCHED transfer: `orderId`, or the order it was matched to. */
  @Post(':transferId/pay')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  pay(
    @Req() req: ConsoleRequest,
    @Param('transferId', ParseUUIDPipe) transferId: string,
    @Body() body: PayPaymentTransferBodyDto,
  ): Promise<PaymentTransferDetailDto> {
    const b = bodyOf(body, ['orderId', 'reason']);
    if (b.orderId !== undefined && (typeof b.orderId !== 'string' || !UUID.test(b.orderId)))
      throw new BadRequestException('orderId must be a license order id');
    return this.transfers.pay(transferId, req.consoleIdentity.user.id, {
      orderId: b.orderId as string | undefined,
      reason: reasonOf(b),
    });
  }

  /** Records money sent back outside OctaP, at most what is left to refund. */
  @Post(':transferId/refund')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  refund(
    @Req() req: ConsoleRequest,
    @Param('transferId', ParseUUIDPipe) transferId: string,
    @Body() body: RefundPaymentTransferBodyDto,
  ): Promise<PaymentTransferDetailDto> {
    const b = bodyOf(body, ['amountVnd', 'reason', 'bankReference']);
    if (!Number.isSafeInteger(b.amountVnd) || (b.amountVnd as number) <= 0)
      throw new BadRequestException('amountVnd must be a positive whole number of VND');
    if (b.bankReference !== undefined && (typeof b.bankReference !== 'string' || b.bankReference.length > 100))
      throw new BadRequestException('bankReference must be text of at most 100 characters');
    return this.transfers.refund(transferId, req.consoleIdentity.user.id, {
      amountVnd: b.amountVnd as number,
      reason: reasonOf(b),
      bankReference: (b.bankReference as string | undefined)?.trim() || undefined,
    });
  }

  /** Sets an UNMATCHED transfer aside as not OctaP's. */
  @Post(':transferId/ignore')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  ignore(
    @Req() req: ConsoleRequest,
    @Param('transferId', ParseUUIDPipe) transferId: string,
    @Body() body: IgnorePaymentTransferBodyDto,
  ): Promise<PaymentTransferDetailDto> {
    return this.transfers.ignore(transferId, req.consoleIdentity.user.id, {
      reason: reasonOf(bodyOf(body, ['reason'])),
    });
  }
}
