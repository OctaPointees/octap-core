import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module.js';
import { parseTrustedProxyHops } from '#infra/auth/public-rate-limit.guard.js';
import { OPENAPI_DOCS_PATH, setupOpenApi } from '#api/openapi/openapi.document.js';
import { assertValidEnv } from '#config/env.js';
import { CORRELATION_ID_HEADER } from '#observability/correlation-id.js';
import { consoleCors } from '#api/rest/console-cors.js';
// Before Nest starts: a bad or missing variable stops the process here, all problems listed at once.
const disabledFeatures = assertValidEnv('api');
if (disabledFeatures.length > 0) Logger.warn(`Not configured, answering 503: ${disabledFeatures.join('; ')}.`);
// rawBody: the SePay webhook (OCT-330) checks its signature over the body's exact bytes.
const app = await NestFactory.create<NestExpressApplication>(AppModule, { rawBody: true });
// Decides what `request.ip` is, and so which client public-route rate limits count against.
app.set('trust proxy', parseTrustedProxyHops(process.env.TRUSTED_PROXY_HOPS));
app.enableShutdownHooks();
// Any origin may call the API without credentials, as before: API keys and bearer tokens are sent
// explicitly. Only the consoles' own origins (CONSOLE_ORIGINS) may send the console session cookie
// (OCT-432). X-Request-Id is exposed so a browser caller can read the correlation id and quote it.
app.enableCors(consoleCors(process.env.CONSOLE_ORIGINS, [CORRELATION_ID_HEADER]));
// Swagger UI at /docs and the raw spec at /docs/openapi.json, only where OPENAPI_ENABLED=true
// (local, staging): the document lists every route, including platform-admin ones.
if (setupOpenApi(app)) Logger.log(`API docs at /${OPENAPI_DOCS_PATH}.`);
await app.listen(Number(process.env.API_PORT ?? 3000), process.env.API_HOST ?? '127.0.0.1');
Logger.log('API listening.');
