# OctaP Core

Core scaffold based on the [OctaP design knowledge base](https://github.com/OctaPointees/OctaP-Designing).
The frontend lives in [OctaP_Web](https://github.com/OctaPointees/OctaP_Web). A local, read-only MCP
pilot lives in `ts-sdks/packages/mcp` (`@octap/mcp`) and runs as a separate process; it is not production-ready.

## Repository ownership

```text
contracts/sui/             Sui Move package: capabilities, program_control, policy_version, credit_account
api/
  src/main.ts             NestJS HTTP entrypoint
  src/worker.ts           Separate worker process in the same API package
  src/api/                REST controllers and DTOs
  src/domain/             Feature modules and services (credits, rewards, chain-submit worker)
  src/infra/db/           Drizzle schema, repositories, RLS helper
  src/infra/clients/sui/  Worker-only Sui chain adapter (signer key never in the HTTP process)
  db/postgres/            Generated PostgreSQL migrations
ts-sdks/packages/
  contracts/              Public TypeScript wire types
  chain/                  Backend-only: @mysten/codegen bindings + chain client (not published)
  node/                   Merchant Node SDK (REST)
  browser/                Browser-safe client
  mcp/                    Read-only MCP server (stdio; @octap/mcp)
docs/                     Architecture, implementation guide, roadmap
scripts/                  Ordered builds, unit tests, Nest bootstrap check
```

Core owns application rules, persistence, workers, on-chain invariants and SDK source.
Web owns routes, components, hooks, providers and presentation state. It consumes the public
API and versioned public packages; it never imports Core's domain or infrastructure files.
Private merchant and vendor credentials remain in Core.

**What exists today:** points (earn/redeem/balance/history) and vouchers, backed by PostgreSQL,
plus the SDK clients for them. Earning points now really lands on Sui testnet: the HTTP request
durably accepts the command in Postgres and returns immediately, a worker dispatches it to the
`octap` Move package, and confirmed amounts flow back into the PG projection — see
`docs/roadmap.md`'s known gaps for what's still missing (each organization's Owner must have a
`PROVISION_PROGRAM` change request approved before it can earn or redeem at POS; a voucher's terms and each
customer's voucher are recorded on-chain, with the catalog in Postgres). Everything else in the design is listed in
[the roadmap](docs/roadmap.md) and has no code yet. New features are added as new files; there are
no empty slots to fill.

Read [the roadmap](docs/roadmap.md), [the implementation guide](docs/implementation-guide.md) and
[architecture map](docs/architecture.md) before implementing a feature.
The folder organization borrows Harbor's transport/domain/infra separation while retaining NestJS.

## Local commands

Use Node.js 24 LTS and npm 11, from this repository root:

```sh
npm ci
npm run format:check     # Prettier; `npm run format` fixes
npm run lint
npm run build
npm run typecheck
npm test                  # unit tests (no infrastructure needed)
npm run test:integration  # real Postgres/Redis via testcontainers (Docker or Podman)
npm run test:coverage     # both, with the coverage gate CI enforces
npm run check:bootstrap
npm run openapi:check     # docs/openapi.json matches the routes (after build)
npm run start:api
npm run start:worker
```

Build order is shared contracts, the chain package, Node/browser SDKs, then API. API binds to
localhost:3000 and needs `DATABASE_URL` (see [.env.example](.env.example)); apply migrations with
`npm run db:migrate`. Only WorkerModule registers worker providers (chain submit, outcome
reconciler, webhook delivery, indexer, provisioning). Both processes validate their environment at
boot (`api/src/config/env.ts`) and refuse to start on a bad or missing value: the worker needs
`DATABASE_URL` and an issuer signer (`SUI_ISSUER_KMS_KEY_ID`, or off mainnet
`SUI_ISSUER_PRIVATE_KEY`), plus the program admin signer when `ORG_PROVISION_WORKER_ENABLED=true`.
`GET /health` reports database, Redis and Sui reachability (`api/src/observability`).
Supply environment variables through your shell, a root `.env`, or Node's --env-file option.

## Public package handoff

OctaP_Web installs a committed npm tarball of @octap/contracts so a standalone clone builds
without a sibling Core checkout or registry credentials. The only source of these wire types is
`ts-sdks/packages/contracts`. This artifact carries types, not backend business rules.
See [the package handoff guide](docs/package-handoff.md) for regeneration and future registry releases.

## Verification scope

Format check, lint, build, typecheck, unit tests, integration tests against real PostgreSQL/Redis
(with a coverage gate) and the Nest bootstrap check run in CI. See [api/tests/README.md](api/tests/README.md).
CI is advisory: a private repo on the free plan can't require status checks before merge.
Chain and Enoki calls are faked in tests; nothing in CI touches Sui testnet.
