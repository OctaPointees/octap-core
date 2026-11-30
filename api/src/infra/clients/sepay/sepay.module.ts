import { Module } from '@nestjs/common';
import { SepayApiClient } from './sepay-api.client.js';

/**
 * SePay's API (OCT-330 part 3). Imported by `worker.module.ts` only: reconciliation runs in the
 * worker, and the HTTP process has no reason to hold the API token.
 */
@Module({ providers: [SepayApiClient], exports: [SepayApiClient] })
export class SepayModule {}
