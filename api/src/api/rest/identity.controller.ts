import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpException,
  Ip,
  ParseUUIDPipe,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import { IdentityService } from '#domain/identity/identity.service.js';
import { CustomerPhoneService } from '#domain/identity/customer-phone.service.js';
import type {
  CompleteSignInBodyDto,
  CustomerPhoneConfirmBodyDto,
  CustomerPhoneSendBodyDto,
  SignInPhoneBodyDto,
  SignInPhoneShareBodyDto,
  SignInPhoneVerifyBodyDto,
  VerifyCustomerBodyDto,
} from '../dto/identity.dto.js';
import type {
  CustomerPhone,
  CustomerSignInPhoneRequired,
  CustomerSignInPhoneShare,
  CustomerSignInResult,
  SentPhoneCode,
  VerifyCustomerResponse,
} from '@octap/contracts';
import { Public } from '#infra/auth/public.decorator.js';
import { PublicRateLimitGuard } from '#infra/auth/public-rate-limit.guard.js';
import { SandboxSupported } from '#infra/auth/sandbox.decorator.js';
import { Scopes } from '#infra/auth/scopes.decorator.js';
import { Tenant } from '#infra/auth/tenant.decorator.js';
import type { TenantContext } from '#infra/auth/tenant-context.js';
import { renderSignInError, renderSignInPage } from './customer-sign-in.page.js';

/** The part of Express's response the sign-in page sets its status through. */
interface StatusResponse {
  status(code: number): unknown;
}

/**
 * Customer sign-in on Core's own page (OCT-394). `@Public()`: the caller is the customer's browser,
 * which never holds a merchant API credential. Google's credential is the proof of identity and is
 * only ever posted to Core. Limited per client IP.
 */
@Public()
@UseGuards(PublicRateLimitGuard)
@Controller('v1/identity/sign-in')
export class IdentityController {
  constructor(private readonly identity: IdentityService) {}

  /** The sign-in page (HTML), opened by `@octap/browser-sdk`. A refused request gets an error page. */
  @Get()
  @Header('Cache-Control', 'no-store')
  @Header('Content-Type', 'text/html; charset=utf-8')
  @Header('X-Frame-Options', 'DENY')
  @Header('Content-Security-Policy', "frame-ancestors 'none'")
  @Header('Referrer-Policy', 'no-referrer')
  async page(
    @Query('organizationId', ParseUUIDPipe) organizationId: string,
    @Query('origin') origin: string | undefined,
    @Query('ephemeralPublicKey') ephemeralPublicKey: string | undefined,
    @Res({ passthrough: true }) response: StatusResponse,
  ): Promise<string> {
    try {
      return renderSignInPage(await this.identity.startSignIn({ organizationId, origin, ephemeralPublicKey }));
    } catch (error) {
      if (!(error instanceof HttpException) || error.getStatus() >= 500) throw error;
      response.status(error.getStatus());
      return renderSignInError(error.message);
    }
  }

  @Post('complete')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  complete(
    @Body() body: CompleteSignInBodyDto,
  ): Promise<CustomerSignInResult | CustomerSignInPhoneRequired | CustomerSignInPhoneShare> {
    return this.identity.completeSignIn(body?.requestId, body?.credential);
  }

  /** A new customer's phone step (OCT-280): a code to the number they typed. */
  @Post('phone')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  sendPhoneCode(@Body() body: SignInPhoneBodyDto, @Ip() ip: string): Promise<SentPhoneCode> {
    return this.identity.sendSignInPhoneCode(body?.requestId, body ?? {}, ip);
  }

  /** The code: the number is verified, and sign-in finishes. */
  @Post('phone/verify')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  verifyPhone(@Body() body: SignInPhoneVerifyBodyDto): Promise<CustomerSignInResult> {
    return this.identity.verifySignInPhone(body?.requestId, body?.code);
  }

  /** A customer with a verified number joins this business, sharing the number or not (OCT-424). */
  @Post('phone/share')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  sharePhone(@Body() body: SignInPhoneShareBodyDto): Promise<CustomerSignInResult> {
    return this.identity.shareSignInPhone(body?.requestId, body?.share);
  }
}

/**
 * A signed-in customer's phone number (OCT-280), called by `@octap/browser-sdk` from the merchant's
 * page with the customer token Core signed at sign-in, in the body. `@Public()`: no merchant API
 * credential; limited per client IP.
 */
@Public()
@UseGuards(PublicRateLimitGuard)
@Controller('v1/identity/phone')
export class CustomerPhoneController {
  constructor(private readonly phone: CustomerPhoneService) {}

  /** A code to the new number. */
  @Post('send')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  send(@Body() body: CustomerPhoneSendBodyDto, @Ip() ip: string): Promise<SentPhoneCode> {
    return this.phone.send(body ?? {}, ip);
  }

  /** The code: the new number replaces the old one. */
  @Post('confirm')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  confirm(@Body() body: CustomerPhoneConfirmBodyDto): Promise<CustomerPhone> {
    return this.phone.confirm(body ?? {});
  }
}

/**
 * The merchant backend's side of identity, behind the API-key guard: the organization comes from
 * the credential, and a customer token issued for another organization is refused.
 */
@Controller('v1/identity')
export class CustomerVerificationController {
  constructor(private readonly identity: IdentityService) {}

  @Post('verify')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @Scopes('read')
  // A read sent as a POST (the token stays out of the URL), and the first step of the POS flow.
  @SandboxSupported()
  async verify(@Tenant() tenant: TenantContext, @Body() body: VerifyCustomerBodyDto): Promise<VerifyCustomerResponse> {
    if (typeof body?.idToken !== 'string' || !body.idToken) throw new BadRequestException('idToken is required');
    return this.identity.verifyCustomer(body.idToken, tenant.organizationId);
  }
}
