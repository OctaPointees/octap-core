# Webhooks domain

Signed event delivery to merchant-registered endpoints.

- `webhook-endpoints.service.ts`: register/list/enable/disable/rotate-secret. The raw secret is
  only ever returned on register or rotate; it's stored as plaintext in Postgres because the
  server must recompute the HMAC at send time — needs a secrets manager/KMS before production.
- `webhook-delivery.service.ts`: lists deliveries (newest first, 50 or up to 200; the console can narrow
  them to one endpoint, event type or status: `readDeliveryQuery` in `console-webhooks.service.ts`)
  and their attempts; `replay()` re-queues a
  DEAD_LETTER delivery without changing its id or its event's id, and `replayAll()` every one of an
  ACTIVE endpoint since a time, up to `WEBHOOK_BULK_REPLAY_LIMIT` per call (`webhook.test` never).
- `webhook-events.service.ts`: `GET /v1/events`, the organization's webhook events by `sequence`, for
  a receiver catching up. It stays `LATE_COMMIT_WINDOW_MS` behind the clock (see below).
- `webhook-delivery.worker.ts` / `.processor.ts`: polls due deliveries, signs the exact request
  body with the endpoint's secret, POSTs it, and retries with backoff up to `MAX_DELIVERY_ATTEMPTS`
  before dead-lettering. A `webhook.test` delivery is tried once and dead-letters on its first
  failure. Registered only in `api/src/worker.module.ts`, same rule as every worker.
- `webhook-signing.util.ts`: HMAC-SHA256 signing/verification shared by the processor and tests.
  `ts-sdks/packages/node/src/webhooks.ts` has the receiver-side equivalent for merchants.

## Delivery (OCT-429)

- **Body**: `id`, `type`, `data`, plus `occurredAt` (the event's `createdAt`), `sequence`,
  `organizationId` and `apiVersion` (`WEBHOOK_API_VERSION`).
- **Signature**: `x-octap-webhook-signature: t=<unix s>,v1=<hex>`, HMAC-SHA256 of `<t>.<body>`;
  `x-octap-timestamp` repeats `t`. The SDK refuses a `t` more than 300 s off. After a rotation the
  old secret is kept in `previous_secret` for 24 h and signs a second `v1`. The older
  `x-octap-signature` (body only, current secret) is still sent so receivers on SDK 0.6 keep working;
  drop it in a later release. It is a new header, not a new format for the old one, because an old
  verifier would refuse `t=…` outright.
- **Retries**: 1, 5, 30, 120, 300, 600, 1440, 1440 minutes: 9 attempts over about 2.7 days.
- **Attempts**: each HTTP attempt is a `webhook_delivery_attempts` row (status, duration, the first
  1 KB of the answer, error). `attemptNumber` counts again from 1 after a replay.
- **Subscriptions**: `webhook_endpoints.event_types`, null for every type. `recordEvent` queues a
  delivery only for an endpoint that takes the type. Set on register or with `PATCH` (Owner).
- **Auto-disable**: the first failure sets `failing_since`, any success clears it, and a failure more
  than 48 h after the previous one (`last_failure_at`) starts it over. A failure 72 h
  (`WEBHOOK_AUTO_DISABLE_AFTER_HOURS`) after it turns the endpoint DISABLED with
  `disabled_reason = 'FAILING'`, under the row lock, once: it records the internal
  `webhook.endpoint.auto_disabled` event (a console notification, never delivered) and an audit row
  by the system. Enabling clears both. A disabled endpoint's claimed deliveries dead-letter, so they
  can be replayed in bulk once it is back. Test pings never count.

- `console-webhooks.service.ts`: the console routes, each inside its access check's transaction. An
  Owner or Business Developer lists endpoints, deliveries and attempts, sends a test event and replays
  dead-lettered deliveries, one or in bulk: what building and debugging an integration takes. Only the
  Owner registers, chooses an endpoint's events, disables, enables or rotates a secret, since registering chooses where the
  organization's events go and returns the signing secret, and the others can break a live
  integration at once (the same line as a live `write` API key).
  The Owner can also change an endpoint's URL (`PUT .../endpoints/:id/url`: same check as
  registering, the secret stays, pending deliveries go to the new URL on their next try, the
  failing streak starts over) or delete it (`DELETE .../endpoints/:id`: its deliveries and attempts
  go with it, the events stay). Both are console-only, never through MCP, and audit only the origins.

Persistence is `infra/db/repositories/webhooks.repository.ts`; HTTP is
`api/rest/console-webhooks.controller.ts` (the Owner manages endpoints) and
`api/rest/webhooks.controller.ts` (a `read` API key lists endpoints, deliveries and `GET /v1/events`;
no key changes them).

## The outbox: `organization_events` (OCT-325)

Every event is one row in `organization_events`, written by `recordEvent(tx, ...)`
(`infra/db/repositories/events.repository.ts`) inside the transaction of the change it describes,
so it commits or rolls back with that change. It is written whether or not the organization has an
endpoint, then queued as one `webhook_deliveries` row per ACTIVE endpoint in the same transaction.
Nothing is ever emitted after a commit, so no event is lost to a crash between the two.

- The event's `id` is the body's `id` and `x-octap-event-id`: the same for every endpoint, and kept
  across retries and replays. A delivery's own `id` only names that delivery (replay, the list).
- `sequence` orders an organization's events for a reader that resumes from the last one it saw
  (the console stream, OCT-326). It is assigned at insert, not commit: don't assume a lower one has
  always committed first.
- `recordEvent` is typed by event: the payload must be that type's `data` from `@octap/contracts`.
- Events are kept 30 days (`EventRetentionWorker`, OCT-326), except one still owed to an endpoint
  (PENDING) or that may still be replayed (DEAD_LETTER). Deleting an event deletes its deliveries, so
  the delivery list shows the last 30 days.
- The console event stream reads the same table (see `domain/events/README.md`).
- Each caller records only on the path that made the change (a guarded conditional update, a new
  key), so a retry or a lost race records nothing.

Events (types in `@octap/contracts`' `WebhookEvent`):

| Event | When | Sent by |
| --- | --- | --- |
| `credits.earned` | an earn is accepted (still PENDING on-chain), not on a retried key | `CreditsRepository.recordEarnTransaction` |
| `credits.earn.confirmed` | the chain confirmed an earn | `CreditsRepository.confirmEarnOnChain` |
| `credits.earn.failed` | an accepted earn definitely failed, or stopped waiting for budget | `CreditsRepository.failEarnOnChain`, `failAwaitingEarn`, `cancelAwaitingEarn` |
| `credits.earn.awaiting_budget` | an accepted earn waits for a budget top-up | `CreditsRepository.recordEarnTransaction`, `holdEarnForBudget` |
| `budget.low` | the fullest budget shard crossed one of the Owner's percentages used, or the budget lasts the Owner's days or fewer | `BudgetAlertsRepository.record` (`BudgetWarningWorker`) |
| `budget.issuance_unusual` | more points today than the Owner's daily limit, or no earn for the Owner's quiet hours | `BudgetAlertsRepository.record` (`BudgetWarningWorker`) |
| `points.expiring` | a customer's points are 30, then 7, days from expiry | `PointsExpiryRepository.noticeExpiringPoints` (`PointsExpiringWorker`) |
| `license.usage_threshold` | this license month's transactions reached 80% or 100% of the limit | `takeLicenseTransaction` |
| `license.expiry_notice` | the latest license is 30/7/1 days from its end, entered grace, or expired; or a renewed license is 30/7/1 days from its end and the next one lacks some of its features (`featuresLost`) | `LicensesRepository.recordExpiryNotices` (`LicenseExpiryWorker`) |
| `license.activated` / `license.renewed` / `license.upgraded` | a SePay transfer paid a license order: a license from now, following one still in force, or a higher tier from now with the days left added | `PaymentTransfersRepository.processNext` (`PaymentTransferWorker`) |
| `license.payment_needs_attention` | a transfer for one of the organization's orders couldn't pay it (too little, expired, canceled, already paid) | `PaymentTransfersRepository.processNext` |
| `credits.redemption.confirmed` | the chain confirmed a POS redemption | `CreditsRepository.confirmPosRedemptionOnChain` |
| `credits.reversed` | a CONFIRMED earn or redemption was reversed in the ledger (not on a replayed key) | `CreditsRepository.recordReversalTransaction` |
| `voucher.granted` | the chain recorded a grant, free claim or reissue (OCT-263, with `reissuedFromOwnershipId`) | `RewardsRepository.confirmVoucherGrant` |
| `voucher.redeemed` | the chain recorded a customer-signed use | `RewardsRepository.confirmVoucherUse` |
| `voucher.created` | a voucher is created, alone or by a batch, or an archived code is imported again | `createVoucher`, `createVoucherBatch` |
| `voucher.submitted` | an activation waits for an Owner (approval required) | `RewardsRepository.queueApproval` |
| `voucher.returned` | a submission was rejected or withdrawn; back to DRAFT | `RewardsRepository.decide` |
| `voucher.activated` | ACTIVE: the chain confirmed its terms, or a paused one was resumed | `setPublished`, `updateVoucher` |
| `voucher.publish.failed` | its terms never reached the chain | `RewardsRepository.failVoucherPublish` |
| `voucher.paused` | an Owner or an API key paused it | `RewardsRepository.updateVoucher` |
| `voucher.archived` | its batch was archived before it went live | `RewardsRepository.archiveVoucherBatch` |
| `voucher.expired` | its claim window closed while ACTIVE, PAUSED or DEPLETED, or the Owner ended it early (`endedEarly`); now EXPIRED | `expireDueVouchers` (sweep or read), `RewardsRepository.endVoucherEarly` |
| `voucher.member_expired` | a customer's voucher reached its own deadline unused; now EXPIRED | `expireDueVouchers` (sweep or read) |
| `voucher.member_expiring` | a customer's unused voucher is within `VOUCHER_EXPIRING_NOTICE_DAYS` (3) of its deadline; once per voucher (`expiring_notice_at`) (OCT-429) | `noticeExpiringVouchers` (`VoucherExpiryWorker`) |
| `credits.redemption.failed` | a POS redemption or paid voucher claim will never be confirmed and its hold was released: `REJECTED` by the chain, or `NOT_SIGNED` and abandoned (OCT-429) | `CreditsRepository.failPosRedemptionOnChain`, `releaseAbandonedPosHolds` |
| `member.created` | a customer enrolled in the organization for the first time (OCT-429) | `IdentityRepository.enroll` |
| `membership.level.changed` | a customer's level changed: moved by the level worker (with the refund that lowered it), set by the Owner or the business's server, or moved off a removed level; never for a check that keeps it, nor a change of source only (OCT-429) | `MembershipRepository` (`recordChange`, `removeLevel`) |
| `membership.settings.changed` | an Owner saved the membership settings (OCT-429) | `MembershipRepository.updateSettings` |
| `webhook.test` | an Owner or Business Developer sent a test ping from the console with their own `message`; delivered to that one endpoint only, tried once, never replayed; one per endpoint every 10 seconds (429 with `Retry-After`) | `EventsRepository.recordTestEvent` |

Voucher lifecycle events carry the voucher as it is right after the change (`VoucherLifecycleEventData`:
`status` including `ARCHIVED`, `publishStatus`, `createdBy`, `activatedBy`, `updatedAt`). An approval
sends nothing of its own: it starts publishing, and `voucher.activated` or `voucher.publish.failed`
follows. A voucher paused while publishing stays paused when the chain confirms it, so it sends
`voucher.activated` only when resumed. Archiving a voucher that waits for approval sends
`voucher.archived`, not `voucher.returned`. Running out of supply (`DEPLETED`) sends nothing. Expiry is
written by `VoucherExpiryWorker` (every `VOUCHER_EXPIRY_SWEEP_INTERVAL_MS`, 60 s by default) or by the
read that meets it first, so its two events arrive within about a minute of the deadline. Neither
is audited: nobody made the change.

The two `*.confirmed` events are recorded inside the confirm's own transaction (OCT-209), and only
the caller that wins the PENDING guard reaches them, so a transaction gets exactly one whether the
chain-submit worker, POS finalize, `ChainOutcomeReconciler` or the indexer confirmed it.
`credits.reversed` and `voucher.redeemed` follow the same rule (OCT-244), the latter behind the
conditional `AVAILABLE -> REDEEMED` update, so a losing concurrent redeem records nothing.

`credits.earned.data` carries `purchaseAmount` and `estimatedPoints`, not `pointsAmount`, and
`campaignId` when a campaign boosted the earn (OCT-340).
The confirmed event carries the actual `pointsAmount`.
