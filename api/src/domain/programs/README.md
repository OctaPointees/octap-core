# Programs domain

Per-organization on-chain programs: provisioning them, and resolving the calling organization's
program for every chain dispatch. There is no shared or default program — an organization's earn
only ever runs against the program provisioned for it.

- `programs.service.ts`: `provisionForOrganization()` creates a new `ProgramControl`, publishes
  and activates a `PolicyVersion`, and mints an `IssuerCap` for a given recipient address, then
  records the resulting object ids in Postgres (`infra/db/repositories/programs.repository.ts`).
  Race-safe: the organization's `programs` row is reserved (`PROVISIONING`) _before_ any chain
  call, so the unique index on `organization_id` admits exactly one concurrent caller — every
  other caller gets a `ConflictException` without minting anything. An on-chain failure releases
  the reservation for a retry; a DB failure after minting leaves it `PROVISIONING` (no duplicate
  mint) and logs the minted object ids for manual repair.
- Worker-only, registered directly in `worker.module.ts` (not `domain/domain.module.ts`, which
  `AppModule` also imports): it depends on `infra/clients/sui/program-admin.client.ts`, which
  signs with the program admin key (`SUI_PROGRAM_ADMIN_KMS_KEY_ID`; see `docs/kms-signer.md`) — an `AdminCap` signer with a much larger blast radius
  than the earn-only `IssuerCap` signer, so it must never reach the HTTP process.
- `topUpBudget()` refills an organization's issuance budget (`budget_shard::top_up`, signed by the
  same `AdminCap` key) when its budget shards drain, split across shards like the initial budget.
  `programs.total_budget` keeps the provisioning-time figure; the chain holds the live remaining.
  A `BUDGET_TOP_UP` change request is the only way to run it (`domain/administration`). It needs no
  review when it fits within `programs.budget_cap`, and is refused otherwise.
- `programs.budget_cap` is the most the program may ever be funded with: the initial budget plus
  every top-up that has not FAILED must stay within it. Since an earn only moves points from
  remaining to issued, that sum is issued + remaining, so it is checked in Postgres without reading
  the chain. The cap is Core-only (no Move change, the chain never sees it): it gates whether a
  `top_up` may be sent. It is set at set-up (`budgetCap`, default `totalBudget`) and changed only by
  a `PROGRAM_CAP_CHANGE`: the Owner raises or lowers it at once with a code from their sign-in email, with no
  review and no bound, but never below what is already funded, so nothing is clawed back.
- `rotateEarnRate()` replaces the organization's base earn rate (OCT-341): it publishes policy
  version `n + 1` with the new `earn_bps` (same expiry) and calls `activate_policy` only, never
  `issue_cap`, so the existing `IssuerCap` keeps signing earns. The `programs` row is then updated in
  place (`policyVersionId`, `policyVersion`, `earnBps`): it tracks whichever policy is active now.
  An approved `UPDATE_EARN_RATE` change request (since OCT-407 approved on submission, once the Owner
  typed the organization's slug) is the only way to run it
  (`EarnRateChangeProcessor`). The request records the policy version it was proposed against, so an
  approval or a worker run after another rotation is refused; an unknown chain outcome stays
  `UNKNOWN` and blocks approving another rotation until an operator settles it. An earn signed
  against the old policy in the moment between activation and the row update aborts with
  `EPolicyNotActive`; the earn submit path then resubmits once against the row's new policy.
- `provisionForOrganization()` runs only for an approved `PROVISION_PROGRAM` change request
  (`OrganizationProvisioningProcessor`): any Owner proposes the terms (earn rate, point expiry,
  initial budget, optional budget cap) with a code from their own sign-in email (`EMAIL_CODE_CHANGES`), a
  System Admin approves, and the worker executes. The shard count is not a
  merchant term: the worker takes it from `PROGRAM_SHARD_COUNT` (1–16, default 1). There is no
  direct route or script: the merchant chooses its commercial terms and OctaP executes them.

Tenant isolation is enforced on-chain, not here: `contracts/sui/tests/credit_account_tests.move`'s
`earn_rejects_issuer_cap_scoped_to_a_different_program` proves an `IssuerCap` minted for one
program aborts (`EWrongProgram`) against another program's account, before this domain's code is
even reached.

## Resolving an organization's program

`program-config.ts`'s `resolveProgramConfig(repo, organizationId)` is the single lookup every
chain dispatch path goes through (`ProgramsRepository.findByOrganization`, no second lookup). It
returns the row's `OctapProgramConfig` (`programControlId`, `policyVersionId`, `issuerCapId`,
`operationShardIds`, `budgetShardIds`) only for an `ACTIVE` row with all on-chain ids and a
non-empty, equal-length shard pair; anything else throws `ProgramNotProvisionedError`:

- `EarnService` and `PosRedemptionService.reserve` check it (via `requireProgramConfig`) before
  holding any points and map it to **HTTP 422** (`Organization <id> has no on-chain program
provisioned (<reason>)`) — the request is rejected, nothing is recorded. Redeem resolves nothing
  further: `credit_account::redeem` takes only the member's `CreditAccount`, which was opened in
  (and records) its organization's program.
- `ChainSubmitProcessor` resolves it again from the operation's `tenantId` before any chain call
  (`openAccount` and `earn` both take the resolved config), so an operation that was accepted
  before its program disappeared fails cleanly (`FAILED`, reservation released) instead of
  writing into another organization's program.

Re-provisioning an organization that already has members is handled on their next earn
(OCT-244): their accounts are still in the old program, so `earn` aborts with `EWrongProgram`.
`ChainSubmitProcessor` then reads the account's on-chain `program_id` and reopens the account in
the current program only if that id really is a different program. The old account's credits are
not moved; see `docs/roadmap.md`. This is not the same as a package republish: there every
object, accounts included, belongs to the abandoned package, so `contracts/sui/DEPLOYMENTS.md`'s
manual reset still applies.

Reasons it rejects: no `programs` row, a row still `PROVISIONING`, a row missing on-chain ids, or
a row provisioned before OCT-41's shards (migration `0005` backfilled those with no shards — they
need re-provisioning). To onboard any organization, its Owner requests `PROVISION_PROGRAM`.

Members read the same rules on the member portal (role gaps, Hiếu 2026-12-21): `GET /v1/me/programs` carries each shop's `rules`, the ones in force and the upcoming changes with their `effectiveAt`, so the portal shows "From <date>, …" for a change that gives members less while it waits out the notice period.
