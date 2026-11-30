import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type {
  PaymentTransferActionDto,
  PaymentTransferDetailDto,
  PaymentTransferDto,
  PaymentTransferPage,
  PaymentTransferStatus,
} from '@octap/contracts';
import {
  PaymentTransferActionError,
  PaymentTransfersRepository,
  type PaymentTransfer,
  type PaymentTransferActionRow,
} from '#infra/db/repositories/payment-transfers.repository.js';

function toDto(transfer: PaymentTransfer): PaymentTransferDto {
  return {
    id: transfer.id,
    source: transfer.source,
    sepayId: transfer.sepayId,
    sepayTransactionId: transfer.sepayTransactionId,
    gateway: transfer.gateway,
    accountNumber: transfer.accountNumber,
    transferType: transfer.transferType as 'in' | 'out',
    amountVnd: transfer.amountVnd,
    code: transfer.code,
    content: transfer.content,
    referenceCode: transfer.referenceCode,
    transactionAt: transfer.transactionAt.toISOString(),
    status: transfer.status,
    reason: transfer.reason,
    organizationId: transfer.organizationId,
    orderId: transfer.orderId,
    overpaidVnd: transfer.overpaidVnd,
    refundedVnd: transfer.refundedVnd,
    receivedAt: transfer.receivedAt.toISOString(),
    processedAt: transfer.processedAt?.toISOString() ?? null,
  };
}

function toActionDto(action: PaymentTransferActionRow): PaymentTransferActionDto {
  return {
    id: action.id,
    action: action.action,
    reason: action.reason,
    amountVnd: action.amountVnd,
    orderId: action.orderId,
    bankReference: action.bankReference,
    actorId: action.actorId,
    createdAt: action.createdAt.toISOString(),
  };
}

/**
 * The System Admin's view of the transfers SePay reported, and their resolution of the ones that
 * didn't match an order (OCT-330 part 3): pay an order with one, record a refund made outside
 * OctaP, or set one aside. Every action carries a reason and is recorded (see the repository).
 * The controller checks the request; this maps what can't be done to 404, 409 or 400.
 */
@Injectable()
export class PaymentTransferAdminService {
  constructor(private readonly transfers: PaymentTransfersRepository) {}

  async list(query: { status?: PaymentTransferStatus; cursor?: string; limit: number }): Promise<PaymentTransferPage> {
    const page = await this.run(() => this.transfers.list(query));
    return { items: page.items.map(toDto), nextCursor: page.nextCursor };
  }

  async get(id: string): Promise<PaymentTransferDetailDto> {
    const found = await this.transfers.find(id);
    if (!found) throw new NotFoundException('Payment transfer not found');
    return { ...toDto(found.transfer), raw: found.transfer.raw, actions: found.actions.map(toActionDto) };
  }

  async pay(
    id: string,
    actorId: string,
    input: { orderId?: string; reason: string },
  ): Promise<PaymentTransferDetailDto> {
    await this.run(() => this.transfers.pay(id, actorId, input));
    return this.get(id);
  }

  async refund(
    id: string,
    actorId: string,
    input: { amountVnd: number; reason: string; bankReference?: string },
  ): Promise<PaymentTransferDetailDto> {
    await this.run(() => this.transfers.refund(id, actorId, input));
    return this.get(id);
  }

  async ignore(id: string, actorId: string, input: { reason: string }): Promise<PaymentTransferDetailDto> {
    await this.run(() => this.transfers.ignore(id, actorId, input));
    return this.get(id);
  }

  private async run<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (!(error instanceof PaymentTransferActionError)) throw error;
      if (error.kind === 'NOT_FOUND') throw new NotFoundException(error.message);
      if (error.kind === 'CONFLICT') throw new ConflictException(error.message);
      throw new BadRequestException(error.message);
    }
  }
}
