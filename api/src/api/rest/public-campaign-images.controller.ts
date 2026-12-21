import { Controller, Get, NotFoundException, Param, ParseUUIDPipe, Res } from '@nestjs/common';
import { CampaignImageStore, campaignImageKey } from '#infra/clients/campaign-images/campaign-image-store.js';
import { CampaignsRepository } from '#infra/db/repositories/campaigns.repository.js';
import { Public } from '#infra/auth/public.decorator.js';
import { ImageFile } from './csv-file.decorator.js';

interface ImageResponse {
  setHeader(name: string, value: string): void;
  end(body: Buffer): void;
}

/**
 * A campaign's pictures, for anyone with the link (`CampaignImageDto.url`): a store's website, the
 * member app, the console. Served only while the picture is the campaign's; its bytes never change,
 * so browsers and CDNs keep them for a year.
 */
@Public()
@Controller('v1/public/campaign-images')
export class PublicCampaignImagesController {
  constructor(
    private readonly campaigns: CampaignsRepository,
    private readonly store: CampaignImageStore,
  ) {}

  @Get(':organizationId/:campaignId/:imageId')
  @ImageFile('The picture: JPEG, PNG or WebP')
  async image(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
    @Param('imageId', ParseUUIDPipe) imageId: string,
    @Res() res: ImageResponse,
  ): Promise<void> {
    const notFound = new NotFoundException('Picture not found');
    if (!this.store.configured) throw notFound;
    const images = await this.campaigns.listImages(organizationId, [campaignId]);
    const image = images.find((row) => row.id === imageId);
    if (!image) throw notFound;
    const stored = await this.store.get(campaignImageKey(organizationId, campaignId, imageId));
    if (!stored) throw notFound;
    res.setHeader('Content-Type', image.contentType);
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'");
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.end(stored.body);
  }
}
