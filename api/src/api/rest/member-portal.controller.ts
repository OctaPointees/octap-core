import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  HttpException,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type {
  MemberPortalDispute,
  MemberPortalDisputesResponse,
  MemberDisputeEvidence,
  MemberPortalActivityResponse,
  MemberPortalMarketing,
  MemberPortalPhoneSharing,
  MemberPortalProfile,
  MemberPortalProgramsResponse,
  MemberPortalSignInResult,
  MemberPortalVouchersResponse,
} from '@octap/contracts';
import { MemberPortalSignInService } from '#domain/identity/member-portal-sign-in.service.js';
import { MemberPortalGuard, type MemberPortalRequest } from '#domain/member-portal/member-portal.guard.js';
import { MemberPortalService } from '#domain/member-portal/member-portal.service.js';
import { DisputesService } from '#domain/disputes/disputes.service.js';
import type { MemberPortalDisputeBodyDto } from '../dto/disputes.dto.js';
import { Public } from '#infra/auth/public.decorator.js';
import { PublicRateLimitGuard } from '#infra/auth/public-rate-limit.guard.js';
import type { CompleteSignInBodyDto } from '../dto/identity.dto.js';
import type { MemberPortalMarketingBodyDto } from '../dto/member-portal.dto.js';
import { renderMemberPortalSignInPage, renderSignInError } from './customer-sign-in.page.js';

interface StatusResponse {
  status(code: number): unknown;
}

/**
 * Sign-in to the member portal, on Core's own page. `@Public()`: the caller is the customer's
 * browser, from the portal's own origin only.
 */
@Public()
@UseGuards(PublicRateLimitGuard)
@Controller('v1/identity/portal/sign-in')
export class MemberPortalSignInController {
  constructor(private readonly signIn: MemberPortalSignInService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @Header('Content-Type', 'text/html; charset=utf-8')
  @Header('X-Frame-Options', 'DENY')
  @Header('Content-Security-Policy', "frame-ancestors 'none'")
  @Header('Referrer-Policy', 'no-referrer')
  async page(@Query('origin') origin: unknown, @Res({ passthrough: true }) response: StatusResponse): Promise<string> {
    try {
      return renderMemberPortalSignInPage(await this.signIn.start(origin));
    } catch (error) {
      if (!(error instanceof HttpException) || error.getStatus() >= 500) throw error;
      response.status(error.getStatus());
      return renderSignInError(error.message);
    }
  }

  @Post('complete')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  complete(@Body() body: CompleteSignInBodyDto): Promise<MemberPortalSignInResult> {
    return this.signIn.complete(body?.requestId, body?.credential);
  }
}

/**
 * One customer's own points and vouchers at every shop (`planning/2026-12-08_member-portal.md`).
 * `@Public()` keeps shop keys and console sessions out of it: `MemberPortalGuard` admits a portal
 * session only, and every read is bound to the customer it names.
 */
@Public()
@UseGuards(PublicRateLimitGuard, MemberPortalGuard)
@Controller('v1/me')
export class MemberPortalController {
  constructor(
    private readonly portal: MemberPortalService,
    private readonly disputes: DisputesService,
  ) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  profile(@Req() req: MemberPortalRequest): Promise<MemberPortalProfile> {
    return this.portal.profile(req.memberPortal!.endUserId);
  }

  @Get('programs')
  @Header('Cache-Control', 'no-store')
  programs(@Req() req: MemberPortalRequest): Promise<MemberPortalProgramsResponse> {
    return this.portal.programs(req.memberPortal!.endUserId);
  }

  @Get('programs/:membershipId/activity')
  @Header('Cache-Control', 'no-store')
  activity(
    @Req() req: MemberPortalRequest,
    @Param('membershipId') membershipId: string,
    @Query('before') before: unknown,
    @Query('limit') limit: unknown,
  ): Promise<MemberPortalActivityResponse> {
    return this.portal.activity(req.memberPortal!.endUserId, membershipId, { before, limit });
  }

  @Get('vouchers')
  @Header('Cache-Control', 'no-store')
  vouchers(@Req() req: MemberPortalRequest): Promise<MemberPortalVouchersResponse> {
    return this.portal.vouchers(req.memberPortal!.endUserId);
  }

  /** The customer's disputes at this shop, newest first, with the reason when it is theirs to read. */
  @Get('programs/:membershipId/disputes')
  @Header('Cache-Control', 'no-store')
  listDisputes(
    @Req() req: MemberPortalRequest,
    @Param('membershipId') membershipId: string,
  ): Promise<MemberPortalDisputesResponse> {
    return this.disputes.forMember(req.memberPortal!.endUserId, membershipId);
  }

  /**
   * The timeline of what one of the customer's disputes is about (the spend or claim, the voucher,
   * or the earn sent for the order), as the shop's Owner reads it in Trace: when it was held, asked,
   * signed and confirmed, where it came from, and whether it is Verified.
   */
  @Get('programs/:membershipId/disputes/:disputeId/evidence')
  @Header('Cache-Control', 'no-store')
  disputeEvidence(
    @Req() req: MemberPortalRequest,
    @Param('membershipId') membershipId: string,
    @Param('disputeId') disputeId: string,
  ): Promise<MemberDisputeEvidence> {
    return this.disputes.evidence(req.memberPortal!.endUserId, membershipId, disputeId);
  }

  /**
   * "Report a problem" (role gaps): a spend or claim the customer returned or didn't make, a used
   * voucher that didn't work or wasn't theirs, or a purchase that earned nothing. The shop answers it.
   */
  @Post('programs/:membershipId/disputes')
  @Header('Cache-Control', 'no-store')
  fileDispute(
    @Req() req: MemberPortalRequest,
    @Param('membershipId') membershipId: string,
    @Body() body: MemberPortalDisputeBodyDto,
  ): Promise<MemberPortalDispute> {
    return this.disputes.file(req.memberPortal!.endUserId, membershipId, body);
  }

  /**
   * Turns one channel's offers from this shop on or off (email, SMS or Zalo). Withdrawing always
   * works; agreeing only on a channel the shop asks about. Answers the new state of all three.
   */
  @Put('programs/:membershipId/marketing')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  setMarketing(
    @Req() req: MemberPortalRequest,
    @Param('membershipId') membershipId: string,
    @Body() body: MemberPortalMarketingBodyDto,
  ): Promise<MemberPortalMarketing> {
    return this.portal.setMarketing(req.memberPortal!.endUserId, membershipId, body ?? {});
  }

  /**
   * Stops this shop seeing the customer's phone number. The portal's only write. It answers 200 with
   * the new state, not 204 (T7, a deliberate departure from the test answer): the member app reads a
   * JSON body from every call. Stopping again when sharing is already off answers the same.
   */
  @Delete('programs/:membershipId/phone-sharing')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async stopSharingPhone(
    @Req() req: MemberPortalRequest,
    @Param('membershipId') membershipId: string,
  ): Promise<MemberPortalPhoneSharing> {
    await this.portal.stopSharingPhone(req.memberPortal!.endUserId, membershipId);
    return { membershipId, sharesPhone: false };
  }
}
