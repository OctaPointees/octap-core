# Changelog

## 0.3.1

Additive only: no type was removed or narrowed, so `^0.3.0` consumers pick it up as is.

### Added

- Program budget cap: `ProgramTerms.budgetCap`; `IssuanceBudgetDto.budgetCap` and `topUpHeadroom`;
  `GovernanceRequestType` gains `PROGRAM_CAP_CHANGE` (`{ budgetCap }`); `PROVISION_PROGRAM` accepts
  an optional `budgetCap`. A `BUDGET_TOP_UP` within the cap is approved without review.
- System Admin license overview types (OCT-346).
- Platform announcements (OCT-396).
- Organization slug rules and availability check (OCT-367).
- Background CSV export types (OCT-402).
- Membership levels (OCT-408): settings, templates, preview, a customer's level and progress, and the
  history of changes (`rule.reversedTransactionId` after a refund). `LicenseFeature` gains
  `membership.levels`.
