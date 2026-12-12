import { Logger, type INestApplication, type Type } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants.js';
import { ModulesContainer } from '@nestjs/core';
import {
  DocumentBuilder,
  SwaggerModule,
  type OpenAPIObject,
  type OperationObject,
  type ParameterObject,
  type ReferenceObject,
} from '@nestjs/swagger';
import { IS_PUBLIC_KEY } from '#infra/auth/public.decorator.js';
import { PublicRateLimitGuard } from '#infra/auth/public-rate-limit.guard.js';
import { SCOPES_KEY } from '#infra/auth/scopes.decorator.js';
import { ConsoleAccessGuard, PLATFORM_ADMIN_ONLY_KEY } from '#api/rest/console-access.guard.js';
import { EVENT_STREAM_KEY, type EventStreamOptions } from '#api/rest/event-stream.decorator.js';
import {
  CSV_FILE_KEY,
  FILE_REDIRECT_KEY,
  DOCUMENT_FILE_KEY,
  IMAGE_FILE_KEY,
  MULTIPART_KEY,
  type MultipartField,
} from '#api/rest/csv-file.decorator.js';
import { ROUTE_SCHEMAS } from './route-schemas.generated.js';

/** Swagger UI is served at `/docs`, the raw document at `/docs/openapi.json`. */
export const OPENAPI_DOCS_PATH = 'docs';
export const OPENAPI_JSON_PATH = `${OPENAPI_DOCS_PATH}/openapi.json`;

export const SECURITY_SCHEMES = {
  apiKey: 'apiKey',
  consoleSession: 'consoleSession',
} as const;

const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'] as const;

/**
 * How a route is authenticated, read from the same metadata the guards enforce (`@Public()`,
 * `@UseGuards(ConsoleAccessGuard)`, `@PlatformAdminOnly()`, `@Scopes()`),
 * so the document cannot drift from the guards and a new route needs no swagger decorator for auth.
 */
export type RouteAccess =
  | { kind: 'apiKey'; scopes: string[] }
  | { kind: 'console'; platformAdminOnly: boolean }
  | { kind: 'public'; rateLimited: boolean };

/** Whether `/docs` is served. Off unless explicitly enabled, so production does not list its routes. */
export function isOpenApiEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OPENAPI_ENABLED === 'true';
}

/**
 * Serves Swagger UI at `/docs` and the spec at `/docs/openapi.json` when `OPENAPI_ENABLED=true`.
 * Call before `app.init()`/`listen()`: the routes go straight onto the HTTP adapter (outside Nest's
 * router and guards), and Express's not-found handler is registered at init.
 */
export const openApiLogger = new Logger('OpenAPI');

export function setupOpenApi(
  app: INestApplication,
  env: NodeJS.ProcessEnv = process.env,
  build: (app: INestApplication) => OpenAPIObject = buildOpenApiDocument,
): boolean {
  if (!isOpenApiEnabled(env)) return false;
  let document: OpenAPIObject;
  try {
    document = build(app);
  } catch (error) {
    // Docs are a convenience: a document that cannot be built must not stop the API from starting.
    // `npm run openapi:check` builds the same document in CI and fails there instead.
    openApiLogger.error(
      `API docs disabled: ${error instanceof Error ? error.message : String(error)}`,
      error instanceof Error ? error.stack : undefined,
    );
    return false;
  }
  SwaggerModule.setup(OPENAPI_DOCS_PATH, app, document, { jsonDocumentUrl: OPENAPI_JSON_PATH, raw: ['json'] });
  return true;
}

export function buildOpenApiDocument(app: INestApplication): OpenAPIObject {
  const config = new DocumentBuilder()
    // 3.1: the generated schemas are JSON Schema (`type: ['null', 'string']`), which 3.0 rejects.
    .setOpenAPIVersion('3.1.0')
    .setTitle('OctaP Core API')
    .setDescription(
      [
        'REST API of octap-core. Three kinds of caller:',
        '',
        '- **Merchant backend**: `Authorization: Bearer <api key>`. Send `X-Organization-Id` to have the',
        '  key checked against the organization you expect.',
        '- **Console user**: `Authorization: Bearer <Google ID token>` from the console sign-in.',
        '- **Customer device**: public routes with no credential, rate limited per client IP.',
        '',
        'Each operation lists its auth, required scopes and limits in its description and in the',
        '`x-octap-auth` extension. Errors use the shared `ErrorResponse` shape.',
      ].join('\n'),
    )
    .setVersion('v1')
    .addBearerAuth(
      { type: 'http', scheme: 'bearer', description: 'Merchant API key, issued per organization.' },
      SECURITY_SCHEMES.apiKey,
    )
    .addBearerAuth(
      {
        type: 'http',
        scheme: 'bearer',
        description:
          'Google ID token of a signed-in console user. Browsers may instead send the console session cookie (octap_console_session) with the X-OctaP-Console header.',
      },
      SECURITY_SCHEMES.consoleSession,
    )
    .build();

  const document = SwaggerModule.createDocument(app, config);
  annotateOperations(document, collectControllers(app));
  return document;
}

function collectControllers(app: INestApplication): Map<string, Type> {
  const controllers = new Map<string, Type>();
  for (const module of app.get(ModulesContainer).values()) {
    for (const wrapper of module.controllers.values()) {
      const metatype = wrapper.metatype as Type | undefined;
      if (metatype) controllers.set(metatype.name, metatype);
    }
  }
  return controllers;
}

export function routeAccess(controller: Type, handler: (...args: never[]) => unknown): RouteAccess {
  const read = <T>(key: string): T | undefined =>
    (Reflect.getMetadata(key, handler) as T | undefined) ?? (Reflect.getMetadata(key, controller) as T | undefined);
  const guards = [
    ...((Reflect.getMetadata(GUARDS_METADATA, controller) as unknown[] | undefined) ?? []),
    ...((Reflect.getMetadata(GUARDS_METADATA, handler) as unknown[] | undefined) ?? []),
  ];
  if (!read<boolean>(IS_PUBLIC_KEY)) {
    return { kind: 'apiKey', scopes: read<string[]>(SCOPES_KEY) ?? [] };
  }
  if (guards.includes(ConsoleAccessGuard)) {
    return { kind: 'console', platformAdminOnly: read<boolean>(PLATFORM_ADMIN_ONLY_KEY) ?? false };
  }
  return { kind: 'public', rateLimited: guards.includes(PublicRateLimitGuard) };
}

function annotateOperations(document: OpenAPIObject, controllers: Map<string, Type>): void {
  const components = (document.components ??= {});
  components.schemas = { ...components.schemas, ...ROUTE_SCHEMAS, ErrorResponse: ERROR_RESPONSE_SCHEMA };
  components.parameters = { ...components.parameters, OrganizationIdHeader: ORGANIZATION_ID_HEADER };
  const tags = new Set<string>();

  for (const item of Object.values(document.paths)) {
    for (const method of HTTP_METHODS) {
      const operation = item[method];
      if (!operation) continue;
      const [controllerName, handlerName] = (operation.operationId ?? '').split('_', 2);
      const controller = controllers.get(controllerName);
      const handler = controller?.prototype[handlerName] as ((...args: never[]) => unknown) | undefined;
      if (!controller || !handler) throw new Error(`OpenAPI: no handler found for operation ${operation.operationId}`);

      let access = routeAccess(controller, handler);
      // A public route that reads `Authorization` itself (e.g. GET /v1/console/me) is a console route.
      if (access.kind === 'public' && dropAuthorizationHeader(operation)) {
        access = { kind: 'console', platformAdminOnly: false };
      }

      const tag = tagFor(controllerName);
      operation.tags = [tag];
      tags.add(tag);
      applyAccess(operation, access);
      applySchemas(operation, method, operation.operationId!);
      const stream = Reflect.getMetadata(EVENT_STREAM_KEY, handler) as EventStreamOptions | undefined;
      if (stream) applyEventStream(operation, stream);
      const csv = Reflect.getMetadata(CSV_FILE_KEY, handler) as string | undefined;
      if (csv) applyCsvFile(operation, csv);
      const redirect = Reflect.getMetadata(FILE_REDIRECT_KEY, handler) as string | undefined;
      if (redirect) applyFileRedirect(operation, redirect);
      const image = Reflect.getMetadata(IMAGE_FILE_KEY, handler) as string | undefined;
      if (image) applyImageFile(operation, image);
      const documentFile = Reflect.getMetadata(DOCUMENT_FILE_KEY, handler) as string | undefined;
      if (documentFile) applyImageFile(operation, documentFile, ['application/pdf']);
      const multipart = Reflect.getMetadata(MULTIPART_KEY, handler) as MultipartField[] | undefined;
      if (multipart) applyMultipart(operation, multipart);
      for (const response of Object.values(operation.responses)) {
        if (response && 'description' in response && !response.description) response.description = 'Success.';
      }
      operation.responses['4XX'] ??= {
        description: 'Request rejected. `message` says why.',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
      };
    }
  }
  document.tags = [...tags].sort().map((name) => ({ name }));
}

type Schema = Record<string, unknown>;
const schemaRef = (name: string) => ({ $ref: `#/components/schemas/${name}` });

/** A schema that is only `{ $ref }` points straight at its target, so tools show `VoucherDto`, not an alias. */
function refTo(name: string): { $ref: string } {
  const schema = ROUTE_SCHEMAS[name];
  return schema && Object.keys(schema).length === 1 && typeof schema.$ref === 'string'
    ? { $ref: schema.$ref }
    : schemaRef(name);
}

function resolveSchema(schema: Schema | undefined): Schema | undefined {
  const ref = typeof schema?.$ref === 'string' ? schema.$ref.replace('#/components/schemas/', '') : undefined;
  return ref ? resolveSchema(ROUTE_SCHEMAS[ref]) : schema;
}

/**
 * Attaches the schemas scripts/openapi-schemas.mjs generated from each handler's own TypeScript
 * types (`<Controller>_<method>_Body|Query|Response`), so bodies and responses follow the code.
 */
function applySchemas(operation: OperationObject, method: string, operationId: string): void {
  const body = `${operationId}_Body`;
  if (ROUTE_SCHEMAS[body] && method !== 'get') {
    operation.requestBody = { required: true, content: { 'application/json': { schema: refTo(body) } } };
  }

  const query = resolveSchema(ROUTE_SCHEMAS[`${operationId}_Query`]);
  const properties = (query?.properties ?? {}) as Record<string, Schema>;
  const required = new Set((query?.required as string[] | undefined) ?? []);
  const parameters = (operation.parameters ??= []);
  for (const [name, property] of Object.entries(properties)) {
    const { description, ...schema } = property;
    const parameter: ParameterObject = {
      name,
      in: 'query',
      required: required.has(name),
      ...(typeof description === 'string' ? { description } : {}),
      schema,
    };
    // Swagger reflects a keyed `@Query('limit')` as required whatever the signature says; the
    // handler's own type (optional `?` or a default) is the truth, so it replaces the reflected one.
    const reflected = parameters.findIndex((p) => 'in' in p && p.in === 'query' && p.name === name);
    if (reflected >= 0) parameters[reflected] = parameter;
    else parameters.push(parameter);
  }

  const response = `${operationId}_Response`;
  const success = Object.keys(operation.responses).find((status) => /^2\d\d$/.test(status));
  if (ROUTE_SCHEMAS[response] && success) {
    operation.responses[success] = {
      description: 'Success.',
      content: { 'application/json': { schema: refTo(response) } },
    };
  }
}

/** A Server-Sent Events route: its success is a `text/event-stream`, each message's `data` JSON. */
function applyCsvFile(operation: OperationObject, description: string): void {
  const success = Object.keys(operation.responses).find((status) => /^2\d\d$/.test(status)) ?? '200';
  operation.responses[success] = { description, content: { 'text/csv': { schema: { type: 'string' } } } };
}

function applyImageFile(operation: OperationObject, description: string, others: string[] = []): void {
  const success = Object.keys(operation.responses).find((status) => /^2\d\d$/.test(status)) ?? '200';
  const binary = { schema: { type: 'string', format: 'binary' } };
  operation.responses[success] = {
    description,
    content: Object.fromEntries([...others, 'image/jpeg', 'image/png', 'image/webp'].map((type) => [type, binary])),
  };
}

function applyMultipart(operation: OperationObject, fields: MultipartField[]): void {
  const file = { type: 'string', format: 'binary' };
  operation.requestBody = {
    required: true,
    content: {
      'multipart/form-data': {
        schema: {
          type: 'object',
          required: fields.filter((field) => field.required).map((field) => field.name),
          properties: Object.fromEntries(
            fields.map((field) => [
              field.name,
              {
                description: field.description,
                ...(field.kind === 'file'
                  ? file
                  : field.kind === 'files'
                    ? { type: 'array', items: file }
                    : { type: 'string' }),
              },
            ]),
          ),
        },
      },
    },
  };
}

function applyFileRedirect(operation: OperationObject, description: string): void {
  for (const status of Object.keys(operation.responses)) if (/^2\d\d$/.test(status)) delete operation.responses[status];
  operation.responses['302'] = {
    description,
    headers: { Location: { description: 'The file, for about a minute.', schema: { type: 'string' } } },
  };
}

function applyEventStream(operation: OperationObject, stream: EventStreamOptions): void {
  const success = Object.keys(operation.responses).find((status) => /^2\d\d$/.test(status)) ?? '200';
  operation.responses[success] = {
    description: stream.description,
    content: { 'text/event-stream': { schema: { type: 'string' } } },
  };
  if (!stream.resumable) return;
  operation.parameters = [
    ...(operation.parameters ?? []),
    {
      name: 'Last-Event-ID',
      in: 'header',
      required: false,
      description: 'The last `id` received, to resume after it.',
      schema: { type: 'string' },
    },
  ];
}

/** OpenAPI allows `x-` vendor extensions on any object; swagger's type does not declare them. */
type ExtensibleOperation = OperationObject & { 'x-octap-auth'?: Record<string, unknown> };

function applyAccess(operation: ExtensibleOperation, access: RouteAccess): void {
  const notes: string[] = [];
  if (access.kind === 'apiKey') {
    operation.security = [{ [SECURITY_SCHEMES.apiKey]: [] }];
    operation.parameters = [...(operation.parameters ?? []), { $ref: '#/components/parameters/OrganizationIdHeader' }];
    notes.push('**Auth:** merchant API key.');
    if (access.scopes.length) notes.push(`**Required scopes:** ${access.scopes.map((s) => `\`${s}\``).join(', ')}.`);
    operation['x-octap-auth'] = { kind: 'apiKey', scopes: access.scopes };
  } else if (access.kind === 'console') {
    operation.security = [{ [SECURITY_SCHEMES.consoleSession]: [] }];
    notes.push(
      `**Auth:** console user (Google ID token, or the console session cookie with X-OctaP-Console)${access.platformAdminOnly ? ', System Admin only' : ''}.`,
    );
    operation['x-octap-auth'] = { kind: 'console', platformAdminOnly: access.platformAdminOnly };
  } else {
    operation.security = [];
    notes.push(`**Auth:** none (public)${access.rateLimited ? ', rate limited per client IP' : ''}.`);
    operation['x-octap-auth'] = { kind: 'public', rateLimited: access.rateLimited };
  }
  operation.description = [operation.description, notes.join('\n\n')].filter(Boolean).join('\n\n');
}

function dropAuthorizationHeader(operation: OperationObject): boolean {
  const isAuthorization = (p: ParameterObject | ReferenceObject) =>
    'in' in p && p.in === 'header' && p.name.toLowerCase() === 'authorization';
  const before = operation.parameters?.length ?? 0;
  operation.parameters = operation.parameters?.filter((p) => !isAuthorization(p));
  return (operation.parameters?.length ?? 0) < before;
}

/** `ConsoleOrganizationsController` → `Console Organizations`. */
export function tagFor(controllerName: string): string {
  return controllerName
    .replace(/Controller$/, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .trim();
}

/** Nest's built-in exception body; the app has no custom exception filter. */
const ERROR_RESPONSE_SCHEMA = {
  type: 'object' as const,
  required: ['statusCode', 'message'],
  properties: {
    statusCode: { type: 'integer' as const, example: 400 },
    message: {
      oneOf: [{ type: 'string' as const }, { type: 'array' as const, items: { type: 'string' as const } }],
      example: 'idempotencyKey is required',
    },
    error: { type: 'string' as const, example: 'Bad Request' },
  },
};

const ORGANIZATION_ID_HEADER: ParameterObject = {
  name: 'X-Organization-Id',
  in: 'header',
  required: false,
  description: 'Optional. When sent, the request is rejected (403) unless the API key belongs to this organization.',
  schema: { type: 'string', format: 'uuid' },
};
