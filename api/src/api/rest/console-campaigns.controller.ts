import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  UploadedFiles,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileFieldsInterceptor } from '@nestjs/platform-express';
import {
  CAMPAIGN_IMAGE_MAX_BYTES,
  type CampaignDetailDto,
  type CampaignDto,
  type CampaignVoucherActionResponse,
} from '@octap/contracts';
import { ConsoleCampaignsService } from '#domain/rewards/campaigns.service.js';
import { Public } from '#infra/auth/public.decorator.js';
import { ConsoleAccessGuard, McpWritable, type ConsoleRequest } from './console-access.guard.js';
import { Multipart } from './csv-file.decorator.js';
import type {
  ActivateVoucherBatchBodyDto,
  CampaignVouchersBodyDto,
  CreateCampaignBodyDto,
  UpdateCampaignBodyDto,
} from '../dto/console.dto.js';

/**
 * Campaigns from the console (OCT-340): the Owner and a Business Developer list, read and create
 * them (as DRAFT), edit a DRAFT, and add or take out vouchers; only the Owner edits an approved one
 * (with an email code, and never through an AI app), and activates (approves), pauses, resumes, ends
 * or archives one. The `vouchers/activate|pause|resume|archive` routes act on every voucher of the
 * campaign, with the batch routes' rules. Every change is also open to an MCP host the user allowed
 * to make changes, once confirmed (`@McpWritable`, OCT-314), except an approved campaign's edit. See
 * `ConsoleCampaignsService`. Pictures (a cover and details) are added and taken off in the console
 * only, never through an AI app, and load from `PublicCampaignImagesController`.
 */
@Public()
@UseGuards(ConsoleAccessGuard)
@Controller('v1/console/organizations/:organizationId/campaigns')
export class ConsoleCampaignsController {
  constructor(private readonly campaigns: ConsoleCampaignsService) {}

  @Post()
  @McpWritable({ type: 'campaign', resultId: 'id' })
  @Header('Cache-Control', 'no-store')
  create(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Body() body: CreateCampaignBodyDto,
  ): Promise<CampaignDto> {
    return this.campaigns.create(req.consoleIdentity.user.id, orgId, body);
  }

  @Get()
  @Header('Cache-Control', 'no-store')
  list(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Query('includeArchived') includeArchived?: 'true' | 'false',
  ): Promise<CampaignDto[]> {
    return this.campaigns.list(req.consoleIdentity.user.id, orgId, includeArchived);
  }

  @Get(':campaignId')
  @Header('Cache-Control', 'no-store')
  detail(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
  ): Promise<CampaignDetailDto> {
    return this.campaigns.detail(req.consoleIdentity.user.id, orgId, campaignId);
  }

  @Patch(':campaignId')
  @McpWritable({ type: 'campaign', param: 'campaignId' })
  @Header('Cache-Control', 'no-store')
  update(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
    @Body() body: UpdateCampaignBodyDto,
  ): Promise<CampaignDto> {
    return this.campaigns.update(req.consoleIdentity.user.id, orgId, campaignId, body, {
      holder: { identity: req.consoleIdentity, sessionId: req.consoleSessionId },
      // An MCP host's write, or one the user confirmed from the dashboard assistant (OCT-422).
      throughAi: req.mcpToken !== undefined || req.mcpConfirmation !== undefined,
    });
  }

  @Post(':campaignId/vouchers/add')
  @McpWritable({ type: 'campaign', param: 'campaignId' })
  @Header('Cache-Control', 'no-store')
  addVouchers(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
    @Body() body: CampaignVouchersBodyDto,
  ): Promise<CampaignDetailDto> {
    return this.campaigns.addVouchers(req.consoleIdentity.user.id, orgId, campaignId, body);
  }

  @Post(':campaignId/vouchers/remove')
  @McpWritable({ type: 'campaign', param: 'campaignId' })
  @Header('Cache-Control', 'no-store')
  removeVouchers(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
    @Body() body: CampaignVouchersBodyDto,
  ): Promise<CampaignDetailDto> {
    return this.campaigns.removeVouchers(req.consoleIdentity.user.id, orgId, campaignId, body);
  }

  @Post(':campaignId/activate')
  @McpWritable({ type: 'campaign', param: 'campaignId' })
  @Header('Cache-Control', 'no-store')
  activate(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
  ): Promise<CampaignDto> {
    return this.campaigns.transition(req.consoleIdentity.user.id, orgId, campaignId, 'activate');
  }

  @Post(':campaignId/pause')
  @McpWritable({ type: 'campaign', param: 'campaignId' })
  @Header('Cache-Control', 'no-store')
  pause(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
  ): Promise<CampaignDto> {
    return this.campaigns.transition(req.consoleIdentity.user.id, orgId, campaignId, 'pause');
  }

  @Post(':campaignId/resume')
  @McpWritable({ type: 'campaign', param: 'campaignId' })
  @Header('Cache-Control', 'no-store')
  resume(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
  ): Promise<CampaignDto> {
    return this.campaigns.transition(req.consoleIdentity.user.id, orgId, campaignId, 'resume');
  }

  @Post(':campaignId/end')
  @McpWritable({ type: 'campaign', param: 'campaignId' })
  @Header('Cache-Control', 'no-store')
  end(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
  ): Promise<CampaignDto> {
    return this.campaigns.transition(req.consoleIdentity.user.id, orgId, campaignId, 'end');
  }

  @Post(':campaignId/archive')
  @McpWritable({ type: 'campaign', param: 'campaignId' })
  @Header('Cache-Control', 'no-store')
  archive(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
  ): Promise<CampaignDto> {
    return this.campaigns.transition(req.consoleIdentity.user.id, orgId, campaignId, 'archive');
  }

  @Post(':campaignId/vouchers/activate')
  @McpWritable({ type: 'campaign', param: 'campaignId' })
  @Header('Cache-Control', 'no-store')
  activateVouchers(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
    @Body() body: ActivateVoucherBatchBodyDto,
  ): Promise<CampaignVoucherActionResponse> {
    return this.campaigns.activateVouchers(req.consoleIdentity.user.id, orgId, campaignId, body);
  }

  @Post(':campaignId/vouchers/pause')
  @McpWritable({ type: 'campaign', param: 'campaignId' })
  @Header('Cache-Control', 'no-store')
  pauseVouchers(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
  ): Promise<CampaignVoucherActionResponse> {
    return this.campaigns.setVouchersPaused(req.consoleIdentity.user.id, orgId, campaignId, true);
  }

  @Post(':campaignId/vouchers/resume')
  @McpWritable({ type: 'campaign', param: 'campaignId' })
  @Header('Cache-Control', 'no-store')
  resumeVouchers(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
  ): Promise<CampaignVoucherActionResponse> {
    return this.campaigns.setVouchersPaused(req.consoleIdentity.user.id, orgId, campaignId, false);
  }

  @Post(':campaignId/vouchers/archive')
  @McpWritable({ type: 'campaign', param: 'campaignId' })
  @Header('Cache-Control', 'no-store')
  archiveVouchers(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
  ): Promise<CampaignVoucherActionResponse> {
    return this.campaigns.archiveVouchers(req.consoleIdentity.user.id, orgId, campaignId);
  }

  /**
   * Adds a picture: `kind` COVER replaces the cover, DETAIL adds a detail (up to 8). A JPEG, PNG or
   * WebP of up to 5 MB. Either on a DRAFT, only the Owner once approved. 503 until the server has a
   * bucket for them (`CAMPAIGN_IMAGES_BUCKET`).
   */
  @Post(':campaignId/images')
  @Header('Cache-Control', 'no-store')
  @UseInterceptors(
    FileFieldsInterceptor([{ name: 'file', maxCount: 1 }], {
      limits: { fileSize: CAMPAIGN_IMAGE_MAX_BYTES, files: 1, fields: 5 },
    }),
  )
  @Multipart([
    { name: 'file', kind: 'file', required: true, description: 'The picture: JPEG, PNG or WebP, up to 5 MB' },
    { name: 'kind', kind: 'text', required: true, description: 'COVER (replaces the cover) or DETAIL' },
  ])
  addImage(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
    @Body('kind') kind: string,
    @UploadedFiles() files: { file?: { buffer: Buffer }[] } | undefined,
  ): Promise<CampaignDto> {
    return this.campaigns.addImage(req.consoleIdentity.user.id, orgId, campaignId, kind, files);
  }

  /** Takes a picture off the campaign; who may is as for adding one. */
  @Delete(':campaignId/images/:imageId')
  @Header('Cache-Control', 'no-store')
  removeImage(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
    @Param('imageId', ParseUUIDPipe) imageId: string,
  ): Promise<CampaignDto> {
    return this.campaigns.removeImage(req.consoleIdentity.user.id, orgId, campaignId, imageId);
  }
}
