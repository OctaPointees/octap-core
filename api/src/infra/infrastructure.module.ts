import { Module } from '@nestjs/common';
import { PostgresModule } from './db/postgres.module.js';
import { EnokiModule } from './clients/enoki/enoki.module.js';
import { SuiTransactionBuilderModule } from './clients/sui/sui-transaction-builder.module.js';
import { OpenAiModule } from './clients/openai/openai.module.js';
import { ExportStorageModule } from './clients/exports/export-storage.module.js';
const integrationModules = [
  PostgresModule,
  EnokiModule,
  SuiTransactionBuilderModule,
  OpenAiModule,
  ExportStorageModule,
];
@Module({ imports: integrationModules, exports: integrationModules })
export class InfrastructureModule {}
