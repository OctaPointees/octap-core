import { Controller, Get, Query, Res, UseGuards } from '@nestjs/common';
import { EvidenceDriveService } from '#domain/audit/evidence-drive.service.js';
import { Public } from '#infra/auth/public.decorator.js';
import { PublicRateLimitGuard } from '#infra/auth/public-rate-limit.guard.js';
import { FileRedirect } from './csv-file.decorator.js';

/** The part of Express's response the callback needs. */
interface CallbackResponse {
  setHeader(name: string, value: string): unknown;
  redirect(status: number, url: string): void;
  status(code: number): CallbackResponse;
  send(body: string): unknown;
}

/**
 * Google's consent page sends the Owner back here after they allow (or refuse) OctaP to save their
 * sealed records to their Drive. The signed `state` says which organization and which console page:
 * the Owner is sent back there with `?drive=` set.
 */
@Public()
@UseGuards(PublicRateLimitGuard)
@Controller('v1/evidence-drive')
export class EvidenceDriveController {
  constructor(private readonly drive: EvidenceDriveService) {}

  @Get('callback')
  @FileRedirect(
    "Google's consent page comes back here. Redirects to the console page the connection started from, " +
      'with `?drive=` set to `connected`, `cancelled`, `no-permission`, `not-owner` or `failed`; a 400 when ' +
      'the link is not one OctaP made or has expired.',
  )
  async callback(
    @Query('code') code: string | undefined,
    @Query('state') state: string | undefined,
    @Query('error') error: string | undefined,
    @Res() res: CallbackResponse,
  ): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const to = await this.drive.callback({ code, state, error });
    if (!to) {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.status(400).send('This link has expired. Go back to OctaP and connect Google Drive again.');
      return;
    }
    res.redirect(302, to);
  }
}
