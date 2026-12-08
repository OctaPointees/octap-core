import { Controller, Get, Header, Param, ParseUUIDPipe, Query, Req, UseGuards } from '@nestjs/common';
import type {
  BalanceReconciliation,
  LoyaltyTransactionDto,
  LoyaltyTransactionPage,
  ProgramEvidence,
  ProgramRules,
  VoucherOwnershipEvidence,
  VoucherTermsEvidence,
} from '@octap/contracts';
import { LedgerEvidenceService } from '#domain/credits/ledger-evidence.service.js';
import { ProgramRulesService } from '#domain/programs/program-rules.service.js';
import { Public } from '#infra/auth/public.decorator.js';
import { ConsoleAccessGuard, PlatformAdminOnly, type ConsoleRequest } from './console-access.guard.js';
import type { OrganizationTransactionQueryDto } from '../dto/credits.dto.js';

/**
 * The on-chain evidence behind the console's ledger views (OCT-334, for OCT-328), for the Owner and
 * Business Developers. The same reads as an API key's `GET /v1/credits/transactions`, `/program`
 * and `/members/:memberId/reconciliation`, plus the ledger behind vouchers and members' vouchers.
 */
@Public()
@UseGuards(ConsoleAccessGuard)
@Controller('v1/console/organizations/:organizationId')
export class ConsoleLedgerController {
  constructor(
    private readonly evidence: LedgerEvidenceService,
    private readonly programRules: ProgramRulesService,
  ) {}

  @Get('transactions')
  @Header('Cache-Control', 'no-store')
  transactions(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Query() query: OrganizationTransactionQueryDto,
  ): Promise<LoyaltyTransactionPage> {
    return this.evidence.organizationTransactionsAsMember(req.consoleIdentity.user.id, orgId, { ...query });
  }

  @Get('transactions/:transactionId')
  @Header('Cache-Control', 'no-store')
  transaction(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('transactionId', ParseUUIDPipe) transactionId: string,
  ): Promise<LoyaltyTransactionDto> {
    return this.evidence.organizationTransactionAsMember(req.consoleIdentity.user.id, orgId, transactionId);
  }

  @Get('program')
  @Header('Cache-Control', 'no-store')
  program(@Req() req: ConsoleRequest, @Param('organizationId', ParseUUIDPipe) orgId: string): Promise<ProgramEvidence> {
    return this.evidence.programAsMember(req.consoleIdentity.user.id, orgId);
  }

  /** The program's rules: the version in force, those announced for a later date, and every version before. */
  @Get('program/rules')
  @Header('Cache-Control', 'no-store')
  programRulesRead(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
  ): Promise<ProgramRules> {
    return this.programRules.rulesAsMember(req.consoleIdentity.user.id, orgId);
  }

  @Get('members/:memberId/reconciliation')
  @Header('Cache-Control', 'no-store')
  reconciliation(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('memberId', ParseUUIDPipe) memberId: string,
  ): Promise<BalanceReconciliation> {
    return this.evidence.reconcileAsMember(req.consoleIdentity.user.id, orgId, memberId);
  }

  @Get('vouchers/:voucherId/ledger')
  @Header('Cache-Control', 'no-store')
  voucherTerms(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('voucherId', ParseUUIDPipe) voucherId: string,
  ): Promise<VoucherTermsEvidence> {
    return this.evidence.voucherTermsAsMember(req.consoleIdentity.user.id, orgId, voucherId);
  }

  @Get('members/:memberId/vouchers/:voucherOwnershipId/ledger')
  @Header('Cache-Control', 'no-store')
  voucherOwnership(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('memberId', ParseUUIDPipe) memberId: string,
    @Param('voucherOwnershipId', ParseUUIDPipe) voucherOwnershipId: string,
  ): Promise<VoucherOwnershipEvidence> {
    return this.evidence.voucherOwnershipAsMember(req.consoleIdentity.user.id, orgId, memberId, voucherOwnershipId);
  }
}

/** The program's ledger evidence for the System Admin, the same read the organization's console gets. */
@Public()
@UseGuards(ConsoleAccessGuard)
@PlatformAdminOnly()
@Controller('v1/platform/organizations/:organizationId')
export class PlatformLedgerController {
  constructor(private readonly evidence: LedgerEvidenceService) {}

  @Get('program')
  @Header('Cache-Control', 'no-store')
  program(@Param('organizationId', ParseUUIDPipe) orgId: string): Promise<ProgramEvidence> {
    return this.evidence.program(orgId);
  }
}
