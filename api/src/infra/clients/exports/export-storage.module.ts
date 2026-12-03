import { Module } from '@nestjs/common';
import { ExportStorage, S3ExportStorage } from './export-storage.js';

/** The exports bucket (OCT-402), for the API (download links) and the worker (writing files). */
@Module({
  providers: [{ provide: ExportStorage, useFactory: () => new S3ExportStorage() }],
  exports: [ExportStorage],
})
export class ExportStorageModule {}
