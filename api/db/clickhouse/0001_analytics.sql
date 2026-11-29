-- OctaP analytics (OCT-76): a derived copy of what program analytics reads, never a system of record.
-- Postgres stays the source; `AnalyticsExportWorker` keeps these tables in step with it. Each table
-- holds the latest copy of a row: ReplacingMergeTree keeps the highest `version` (the row's
-- `updated_at`, in ms) per key, and every query reads with FINAL. Re-exporting a row is harmless.
-- Every statement is idempotent; the worker applies this file at start. A change goes in a new file.

CREATE TABLE IF NOT EXISTS loyalty_transactions
(
    id UUID,
    organization_id UUID,
    member_id UUID,
    transaction_type LowCardinality(String),
    status LowCardinality(String),
    points_amount Int64,
    -- For a REVERSAL: the type of the transaction it undid (EARN or REDEEM), which says which way the points moved.
    reverses_type LowCardinality(Nullable(String)),
    created_at DateTime64(3, 'UTC'),
    version UInt64
)
ENGINE = ReplacingMergeTree(version)
ORDER BY (organization_id, id);

CREATE TABLE IF NOT EXISTS voucher_ownerships
(
    id UUID,
    organization_id UUID,
    status LowCardinality(String),
    claimed_at DateTime64(3, 'UTC'),
    redeemed_at Nullable(DateTime64(3, 'UTC')),
    expires_at Nullable(DateTime64(3, 'UTC')),
    version UInt64
)
ENGINE = ReplacingMergeTree(version)
ORDER BY (organization_id, id);

CREATE TABLE IF NOT EXISTS members
(
    id UUID,
    organization_id UUID,
    created_at DateTime64(3, 'UTC'),
    version UInt64
)
ENGINE = ReplacingMergeTree(version)
ORDER BY (organization_id, id);

-- The export's own progress: `outbox_sequence` is the outbox sequence it has safely read up to.
CREATE TABLE IF NOT EXISTS export_state
(
    name String,
    value Int64,
    version UInt64
)
ENGINE = ReplacingMergeTree(version)
ORDER BY name;
