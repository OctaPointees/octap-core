import { Module } from '@nestjs/common';
import { PostgresModule } from '#infra/db/postgres.module.js';
import { OtpModule } from '#domain/otp/otp.module.js';
import { AdministrationService } from './administration.service.js';
@Module({ imports: [PostgresModule, OtpModule], providers: [AdministrationService], exports: [AdministrationService] })
export class AdministrationModule {}
