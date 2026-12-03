import { Module } from '@nestjs/common';
import { CacheModule } from '#infra/cache/cache.module.js';
import { PostgresModule } from '#infra/db/postgres.module.js';
import { IdentityModule } from '../identity/identity.module.js';
import { OrganizationSlugsService } from './organization-slugs.service.js';
import { OrganizationsService } from './organizations.service.js';
@Module({
  imports: [PostgresModule, CacheModule, IdentityModule],
  providers: [OrganizationsService, OrganizationSlugsService],
  exports: [OrganizationsService, OrganizationSlugsService],
})
export class OrganizationsModule {}
