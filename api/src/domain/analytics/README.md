# Analytics domain

Program analytics (`GET /v1/console/organizations/:organizationId/analytics/summary`, and the
System Admin's platform reads, OCT-352) show how an organization's points and vouchers actually
moved. `ProgramAnalyticsSummary` in `@octap/contracts` says what each figure means.

## Where the figures come from (OCT-76)

- **`CLICKHOUSE_URL` unset** (today on staging): every figure is a Postgres query
  (`ProgramAnalyticsRepository`).
- **`CLICKHOUSE_URL` set:** an organization's summary reads a derived copy in ClickHouse
  (`AnalyticsStore`), so a busy dashboard never runs aggregates on the Postgres that serves writes.
  The access check still reads Postgres. The answer is the same as Postgres's, figure for figure,
  and an integration spec checks it. While ClickHouse can't be read, the route answers 503. The
  platform's cross-organization reads stay on Postgres.

## The copy

ClickHouse holds three tables (`api/db/clickhouse`): `loyalty_transactions`, `voucher_ownerships`
and `members`, the columns analytics needs and nothing personal. Each keeps the latest version of a
row (ReplacingMergeTree on `updated_at`), so copying a row twice is harmless. Postgres stays the
system of record.

`AnalyticsExportWorker` (worker process) keeps it in step:

1. **First run:** creates the database and tables, then copies every row, page by page.
2. **Every 5 s** (`ANALYTICS_EXPORT_INTERVAL_MS`): reads the outbox (`organization_events`) from
   its cursor. Each event's payload names the rows it touched (`transactionId`,
   `voucherOwnershipId`, `organizationEndUserId`, ...), which are re-read from Postgres by id and
   copied. No trigger or second change log is added. The cursor is saved in ClickHouse
   (`export_state`) only once it's a minute old, since an outbox sequence can become visible late,
   as in the console stream.
3. **Every hour** (`ANALYTICS_RECONCILE_INTERVAL_MS`): re-copies every row whose `updated_at` falls
   in the last two hours. That covers changes that record no event (a member enrolled without a
   transaction) and commits later than a minute.

## Running it locally

`docker-compose up -d` runs ClickHouse on 8123. Set `CLICKHOUSE_URL=http://127.0.0.1:8123`,
`CLICKHOUSE_USER=octap` and `CLICKHOUSE_PASSWORD=octap` (see `.env.example`), then start the worker.
Integration tests start their own ClickHouse; only the spec that tests the copy turns it on.

## Not covered yet

- No staging ClickHouse; where it runs is a separate infra decision.
- A member or voucher deleted in Postgres stays in the copy.
