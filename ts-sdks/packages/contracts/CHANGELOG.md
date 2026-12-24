# Changelog

## 0.11.1

**A campaign can start now.** `CreateCampaignRequest.startsAt` is optional: left out, the campaign starts
when Core creates it. `CampaignDto.startsAt` is still always a time. Additive for callers that send it.

**What an organization has set up so far.** `ConsoleSetupSummary`
(`GET /v1/console/organizations/{organizationId}/setup`, Owner or Business Developer): one
`ConsoleSetupItem` per `CONSOLE_SETUP_ITEMS` entry (points rules, API key, webhook, membership levels,
voucher, campaign, team, sign-in origin), each `done` once the organization has ever had one, whether
the license in force includes it, and `upgradeTo`, the lowest plan on sale that does. For the console's
"Get started" strip. Additive.

**Disputes: one record for both sides, and nobody stalls unseen.** `MemberDisputeEvidence`
(`GET /v1/me/programs/{membershipId}/disputes/{disputeId}/evidence`): the member reads the timeline the
Owner reads in Trace for what the dispute is about, each step with its `MemberDisputeChannel` (the
store's systems, an AI app, the store's team, the member, OctaP) and whether it is Verified, never a key,
person, tool or digest. The `memberDispute` open item (`OpenItem`, `OpenItemCountsByKind`) keeps each open
dispute in the Owner's and Business Developers' notifications until it is answered; `member.dispute.opened`
and `member.dispute.resolved` resolve it. `PlatformOrganization.openDisputes` (`PlatformOpenDisputes`):
how many are open and since when, for a System Admin, read-only. Additive.

**Members' disputes, checked before they are answered.** `ConsoleDispute` gains what OctaP holds about
what was disputed: `transaction` (`ConsoleDisputeTransaction`: the spend or claim, its points, status
and voucher), `voucher` (`ConsoleDisputeVoucher`: the used copy, its status and the copy that replaced
it) and `orderEarn` (`ConsoleDisputeOrderEarn`: for a purchase that earned nothing, the earn the shop
already holds for that order number, by which member), plus `resultTransactionStatus` and
`closedByName`. `DISPUTE_REJECT_REASONS_BY_KIND`: the reject reasons that fit each kind (another is a
400). `DISPUTE_POINTS_ON_THE_WAY`: reject and resolve wait while points for the order are on their way.
`DISPUTE_SHOP_NOT_ACTIVE` joins `DISPUTE_FILE_CONFLICTS`: a paused or closed shop takes no disputes.
Order numbers in disputes match on their letters and digits, ignoring case. A store's earn for an order
the Owner already earned for from a dispute is refused the same way (409 `ORDER_ALREADY_EARNED`). The Owner's fixes from a dispute ask for the
email code again, like reversing from the transactions page. Additive.

## 0.11.0

New: a campaign's `metadata`, the store's own labels for its own systems (which customers or orders
it means the campaign for, say). `CampaignDto.metadata` (`{}` when none), and `metadata` on
`CreateCampaignRequest` and `UpdateCampaignRequest` (an edit replaces it whole). Up to
`CAMPAIGN_METADATA_MAX_KEYS` (20) keys matching `CAMPAIGN_METADATA_KEY_PATTERN`, each value a string of
at most `CAMPAIGN_METADATA_MAX_VALUE_LENGTH` (500) characters. OctaP never reads it: an earn naming the
campaign is boosted whatever it says. It never goes on-chain and members never see it. An approved
campaign's metadata is the Owner's to change, in the console only, like its name.

**Find one person across OctaP (#306).** `PlatformPersonLookup`, `PlatformPerson`,
`PlatformPersonMembership`: `GET /v1/platform/people?q=` gives a System Admin the people with an exact
email or phone number, each with every organization they are a member of. Additive.

## 0.10.1

`EMAIL_CODE_WINDOW_MS` is 30 minutes (was 10): one email code covers the user's changes in that
business and console session for longer. Fewer console changes ask for the code (2026-12-22); the
ones that no longer do still answer an AI app 403, now without naming a code.

## 0.10.0

**Breaking (applications wait for a System Admin, 2026-12-21):** `OrganizationVerification` and
`PersonVerification` drop `attemptsLeft` and `reviewEmail` for the required `retryAt` (when the
person may try again after a round of failed tries, or null), so code that reads the old fields or
builds one must change. `PlatformVerificationDetail` drops `attemptsUsedUp`. New:
`VERIFICATION_WAIT_MINUTES`, `VERIFICATION_ROUNDS_PER_DAY`, `PlatformNationalId`
(`GET /v1/platform/verifications/:organizationId/national-id`), `GovernanceRequest.verificationStatus`,
and `'national_id'` among `IdentityAccessReport` reads. `IDENTITY_CONSENT_VERSION` is `2026-12-21`:
`REVIEW_PHOTOS` is required to start a check.
A company's certificate is no longer read by OCR: `POST …/verification/certificate` keeps it as
`PENDING` and the organization `IN_REVIEW` for a System Admin, who approves it or sends it back
(`REJECTED`, with the reason); it uses no try. `PlatformVerification.authorization.certificateRead` is
null on new papers.
A rejection's reason is no longer shown to the applicant: `OrganizationApplication.reason` is null in
their own list for a rejected application (System Admins still read it), and
`OrganizationVerification.reviewReason` is null once rejected.
New: the account's own notifications (`AccountNotification`, `AccountNotifications`,
`ACCOUNT_NOTIFICATION_KINDS`; `GET /v1/console/me/notifications`, `POST …/read`), and for a System
Admin each application's `priorRejections` (`PriorRejection`: earlier rejected applications with the
same tax ID, or the same person's CCCD: a household's on file or the applicant's own verified one, with their reason) and `?applicant=<email>` on `GET /v1/platform/organization-requests`.
`ORGANIZATIONS_PER_ACCOUNT` is 6 (was 5).
`GovernanceRequest.priorRejections`: each `CREATE_ORGANIZATION` on `GET /v1/platform/change-requests`
carries its own earlier rejections.
The applicant may change a waiting application until its eKYC passes
(`PUT /v1/console/organization-requests/:id`, answered with `OrganizationApplicationCreated`;
`OrganizationApplication.editable` in their own list) or withdraw it
(`POST /v1/console/organization-requests/:id/withdraw`, `OrganizationApplicationWithdrawn`).

## 0.9.0

Role gaps (#297), the trace timeline (#298) and the customer's Cancel (#299). Widens the `^0.8.0` ranges in sdk, verify and api to `^0.9.0`.

**A trace write's timeline (#298).** `TraceWrite.timeline` (new `TraceMoment`, `TraceMomentKind`) lists
what happened to a write and when, oldest first: `HELD` or `ACCEPTED`, `ASKED` (OctaP's box asked to
show it to the customer), `SIGNED` or `SENT`, then `CONFIRMED`, `RELEASED`, `CANCELLED` or
`FAILED`. A write from before these times were kept lists fewer moments. Breaking for code that
builds a `TraceWrite` (a new required field); additive for readers.

**The customer's Cancel (#299).** Cancel in OctaP's confirmation box now gives back what was held
at once (`POST /v1/identity/signer/decline`, new `SignerDecline`), as a `CANCELLED` redemption.
New `CancelledBy` (`BUSINESS` | `CUSTOMER`): `CreditsRedemptionFailedEventData.cancelledBy` and
`TraceMoment.by` (both optional) say who cancelled it. Additive.

### Added

- `RedemptionFailureCode` gains `CANCELLED` (additive webhook value: the business cancelled the
  redemption before the customer signed). Handle unknown values if you switch over it exhaustively.
- `CancelRedemptionResponse`, `CancelVoucherUseRequest`, `CancelVoucherUseResponse`.
- `ReasonInput`, `REVERSAL_REASONS` / `REVERSAL_REASONS_SHOWN`, `API_KEY_BLOCK_REASONS` /
  `API_KEY_BLOCK_REASONS_SHOWN`, `ConsoleReverseTransactionRequest`.
- `PlatformApiCredential`, `BlockApiCredentialRequest`, `UnblockApiCredentialRequest`; `ConsoleCredential.blocked`.
- `MemberPortalActivity.reversalReason` (optional).
- `CHANGE_REQUEST_REJECT_REASONS` / `CHANGE_REQUEST_REJECT_REASONS_SHOWN`, `ChangeRequestRejectInput`, and `ConsoleChangeRequest.reviewReasonCode` (optional): a System Admin rejects a change request with a reason from a list and a note; `reason` alone is still accepted.
- Disputes: `DISPUTE_KINDS`, `DisputeStatus`, `DisputeResolution`, `DISPUTE_REJECT_REASONS` / `DISPUTE_REJECT_REASONS_SHOWN`, `MEMBER_DISPUTE_OPEN_LIMIT`, `MemberPortalDisputeRequest`, `MemberPortalDispute(s)`, `ConsoleDispute(s)` and the console request types.
- `MemberPortalActivity.transactionId` / `disputable` and `MemberPortalVoucher.voucherOwnershipId` / `disputable` (optional): what a member's dispute names, and whether the line can be disputed. `DISPUTE_FILE_CONFLICTS`: the 409 `code`s of filing one.
- Webhooks `member.dispute.opened` and `member.dispute.resolved` (additive event types): a member filed a dispute, and it was closed. Handle unknown types if you switch over `WebhookEventType` exhaustively.
- `MemberPortalProgram.rules` (optional), `MemberPortalRules`, `MemberPortalProgramRules`: a shop's rules in force and the changes it announced, each with `effectiveAt`.
- `isSandbox` (optional) on `ClaimVoucherResponse`, `PrepareVoucherUsesResponse`, `RedeemVouchersResponse`,
  `VoucherOwnershipDto`, `ReverseTransactionResponse`; `ConsoleSandboxReset.vouchersCleared`.
- `OrganizationTransactionQuery.receiptReference`.

### Changed

- Wording only (#296): `LedgerWaiting`'s `CUSTOMER` doc: an unconfirmed checkout redemption is now
  released by OctaP within about a minute of `releasableFrom`, like a paid claim or a voucher use,
  not only on the member's next visit. No type changed.

## 0.8.0

**Why a transaction is still pending.** A pending ledger record can say what it waits for:
`LedgerRecord.waiting` (new optional `LedgerWaiting`) is `CUSTOMER` (with `confirmBy` and
`releasableFrom`), `QUEUED`, `SENT`, `CHECKING` or `BUDGET` (with `until`). The console's
transactions, Trace and members' vouchers fill it; public receipts don't.

**Breaking for code that builds these (additive for readers):** `TraceWrite.failureCode`,
`RequestLogDetail.transactions` and `AuditLogEntry.transactionNow` are new required fields. The last
two use the new `TransactionNow`: a points transaction as it stands now, next to the request or the
audit row that made it.

**Card check before the liveness step (#289).** New `VerificationCardCheck` (`readable`, `issues`):
the answer of `POST .../verification/card-check`, which reads the CCCD photos alone so photos that
would send the attempt to review are taken again first. The liveness challenge's doc now says
`turn_left`, `turn_right` and `smile` follow `neutral` in a random order; `eyes_closed` is no longer
asked.

**Program set-up needs no review (#286), wording only.** The governance and onboarding docs now say
the Owner's set-up is created `APPROVED` once `confirmation` holds the organization's slug, and that
one set-up runs at a time. No type changed.

## 0.7.0

Many breaking changes at once, across several weeks of PRs — read every **Breaking** note below
before upgrading from 0.6.x. Widens the `^0.6.x` ranges in node, verify and api to `^0.7.0`.

**Breaking on the wire.** `externalMemberId` is gone from every response and request, and from the
`member.created` webhook. The sign-in share step is gone. A name and a phone number are per business.

**Breaking (core #261):** `EvidenceDriveState` has a new member, `CHOOSING_FOLDER`, so exhaustive
switches over it need a case; `EvidenceDriveStatus` has new required fields `folderPicker`,
`locationName` and `inSharedDrive`, so code that builds one must add them.

**Breaking:** `ConsoleIdentity.suspendedOrganizations` is a new required field (OCT-439), so code
that builds a `ConsoleIdentity` must add it.

**Breaking (#241):** `OrganizationApplicationInput.website`, `termsUrl` and `description` are now
required, and the `OpenItem` union gains `identityDataAlert` and `identityRetentionOverdue`, so an
exhaustive `switch` over `OpenItem['kind']` needs the new cases.

**Breaking:** an identity's organization (`ConsoleIdentity['organizations'][number]`) gains the
required `verificationStatus` and `verificationRequired` (the console can open only the organization's
verification, closing and founder change; always false where eKYC isn't set up), so code that builds a
`ConsoleIdentity` must add them.

**Breaking (#256):** `PlatformVerificationDetail` gains the required `attemptsUsedUp`, so code that
builds one must add it. Read `verificationRequired`, not `verificationStatus`, to send the user to
verify.

**Breaking (#256, decided by Khánh, 2026-12-19):** a company's certificate is read by OCR on the eKYC
service and checked against the person's eKYC, so nothing is typed from it: `CertificateSubmission` is
gone (the upload is the file alone), and a company's eKYC checks the person's own card against the
CCCD they type, before the certificate. `CERTIFICATE_CHECK_REASONS` (`certificate_unreadable`,
`tax_id_mismatch`, `not_legal_representative`) and `CertificateCheckReason` are new.

**Breaking (#279):** `ConsoleInvitation.persona` and `ConsoleInvitationInput.persona` gain
`'BUSINESS_OWNER'`, so an exhaustive `switch` over persona needs the new case. Inviting an Owner
needs the inviting Owner's own sign-in email code, like making one does.

### Added

- `SignerApproval.summary` (required) and `SignerSummary` / `SignerSummaryVoucher`: what a transaction
  waiting for the customer's signature does (`POINTS_REDEMPTION`, `VOUCHER_CLAIM` or `VOUCHER_USE`; the
  organization's name, the points it spends, the vouchers it buys or uses), for the signing frame to
  show the customer before it signs. Breaking only for code that builds a `SignerApproval`.

- Budget alerts and earns waiting for budget: `BudgetAlertSettings`, `BudgetAlertsDto`,
  `UpdateBudgetAlertsRequest`, `BUDGET_ALERT_DEFAULTS` and `BUDGET_ALERT_LIMITS`
  (`GET/PUT /v1/console/organizations/:id/budget/alerts`); `EARN_AWAITING_BUDGET_HOURS`;
  `IssuanceBudgetAwaiting`; webhook events `credits.earn.awaiting_budget`
  (`CreditsEarnAwaitingBudgetEventData`) and `budget.issuance_unusual`
  (`BudgetIssuanceUnusualEventData`). **Breaking:** `LoyaltyTxStatus` gains `AWAITING_BUDGET` and
  `EarnFailureCode` gains `CANCELLED` (exhaustive switches need a case); `IssuanceBudgetDto.usedPercent`
  and `.awaiting` and `BudgetLowEventData.trigger`, `.daysLeft`, `.daysLeftThreshold`, `.awaitingEarns`
  and `.awaitingPoints` are required (code that builds one must add them); `BudgetWarningThreshold` is
  now any percentage, not `80 | 95`. `MemberPortalActivity.awaitingBudget` marks a waiting earn in the
  member portal, whose ledger record reads `PENDING`.
- Points expiry: `PointsExpirySummary`, `PointsExpiryReport`, `PointsExpiryQuery`, `PointsExpiryBucket`
  and `PointsExpiryPeriod` (`GET /v1/console/organizations/:id/analytics/points-expiry`); the
  `POINTS_EXPIRING` signal; webhook event `points.expiring` (`PointsExpiringEventData`,
  `POINTS_EXPIRING_NOTICE_DAYS`). **Breaking:** `ProgramInsights.pointsExpiry` is required.
- A business closes itself (#19): `ORGANIZATION_CLOSURE_NOTICE_DAYS`, `ORGANIZATION_CLOSING`,
  `OrganizationClosure` and `OrganizationClosureImpact` (`GET /v1/console/organizations/:id/closure`);
  webhook events `organization.closure_scheduled`, `organization.closure_cancelled` and
  `organization.closed`; `ConsoleIdentity.organizations[].scheduledClosure`; and
  `MemberPortalShop.closesAt` (required: breaking for code that builds a `MemberPortalShop`).
  The notice is the longest notice period among the organization's programs, read at approval, never
  below 30 days. Any Owner asks, withdraws or cancels. While closing, earns, starting a campaign and
  license orders answer 409 `ORGANIZATION_CLOSING` (`OrganizationClosingError`, with `closesAt`);
  vouchers still run.
  - `OrganizationClosure.paused` and `.refundsPending` (required: breaking for code that builds one).
  - `ScheduledClosure` `{ closesAt, paused }` for `scheduledClosure`, also on a `SuspendedOrganization`.
  - `ConsoleIdentity.archivedOrganizations` (`ArchivedOrganization`, required: breaking for code that
    builds a `ConsoleIdentity`): closed organizations whose Owners keep reading their sealed records.
  - `GovernanceProposal.payload.reasonCode` and `.immediate`, for a System Admin's `DEACTIVATE`.

- An organization may have several Owners. `ConsoleStaffAccessPatch` takes one change: `status`, or
  `persona` (`BUSINESS_OWNER` or `BUSINESS_DEVELOPER`). Any Owner makes a Business Developer an
  Owner; only the founder changes another Owner, marked by the new `ConsoleStaff.founder`.
  **Breaking for code that builds a `ConsoleStaff`:** `founder` is a new required field. Invitations
  stay for Business Developers. Ownership is no longer transferred: proposing a `TRANSFER_OWNERSHIP`
  change request is a 400.
- Changing the founder through a System Admin, with documents, once the new founder passed eKYC:
  `FounderChange`, `FounderChangeState`, `FounderChangeDocument`, `FounderChangePerson`,
  `FounderChangeObjectionInput`, `FOUNDER_CHANGE_MAX_DOCUMENTS` and
  `FOUNDER_CHANGE_MAX_DOCUMENT_BYTES` for `…/organizations/{id}/founder-change`; and the person's own
  eKYC check, `PersonVerification` and `PersonVerificationChallengeInput` for
  `/v1/console/me/verification`. A founder change is a `TRANSFER_OWNERSHIP` request again.
- Accepting an invitation needs a verified phone number: `PHONE_REQUIRED` and `PhoneRequiredError`,
  the 409 body of `POST /v1/console/invitations/{token}/accept` from an account without one.
- Campaigns go further: `UpdateCampaignRequest` (`PATCH …/campaigns/:id`; an approved campaign keeps
  its start and multiplier), `CampaignVouchersRequest` and `CAMPAIGN_VOUCHERS_MAX`
  (`…/campaigns/:id/vouchers/add|remove`, to add existing vouchers, move them from another campaign or
  take them out), and auto-apply: `CreateCampaignRequest.autoApply`, `CampaignDto.autoApply`, and
  `campaignAutoApplied` on a loyalty transaction and on `credits.earned`. An earn that names no
  campaign now gets the live auto-applied one with the highest multiplier. **Breaking for code that
  builds a `CampaignDto`:** `autoApply` is a new required field.
  - Editing an ACTIVE or PAUSED campaign answers 403 `EMAIL_CODE_REQUIRED` without the email code,
    as ending it does; through an AI app it is refused.
  - A sandbox transaction now carries `campaignId` and `campaignAutoApplied` like a live one, and the
    sandbox history takes the `campaignId` filter (it was a 400).
- Choosing where the Google Drive copy is saved, a folder or a company's shared drive (core #261):
  `EvidenceDrivePickerSession` and `EvidenceDriveFolderRequest`.
- "End now" for a published voucher (core #254): `VoucherEndInput`, `VoucherEndResult`,
  `VoucherEndCopies` and `VoucherEndNotRefunded` for `POST …/vouchers/:id/end`, and
  `VoucherEndedEarly`. **Breaking for code that builds a `VoucherDto`:** `VoucherDto.endedEarly` is
  a new required field (`null` unless the Owner ended it early). `voucher.expired` now carries
  `VoucherExpiredEventData`, which adds `endedEarly`.
- `PlatformVerification.claimConflict` (`TAX_ID`, `NATIONAL_ID` or null) and `CLAIM_CONFLICT_REASON`
  (`claim_conflict`, on a passing try whose tax ID or CCCD another account took meanwhile: it goes to
  review). `VERIFICATION_ATTEMPTS` now counts over the organization's life, failed certificates
  included (#256). **Breaking for code that builds `PlatformVerification`.**
- Business onboarding with a verified phone and eKYC (#241), in `onboarding.ts`:
  - limits and retention: `ORGANIZATIONS_PER_ACCOUNT`, `MAX_ORGANIZATIONS_PER_ACCOUNT`,
    `VERIFICATION_ATTEMPTS`, `VERIFICATION_EVIDENCE_RETENTION_DAYS`, `CERTIFICATE_FILE_RETENTION_DAYS`,
    `VERIFICATION_DETAILS_RETENTION_DAYS`;
  - consent: `IdentityConsentPurpose`, `IDENTITY_CONSENT_VERSION`, `IdentityConsent`, `IdentityConsentInput`;
  - the check: `OrganizationVerificationStatus`, `VerificationOutcome`, `VerificationReason`,
    `VerificationChallenge`, `VerificationIdCard`, `VerificationAttempt`, `OrganizationVerification`,
    `RegistrationCertificate`;
  - the applicant: `ConsoleOnboarding`, `ConsoleProfileInput`, `ConsoleProfile`, `RegisteredBusiness`,
    `ConsolePhoneCodeRequest`, `ConsolePhoneVerifyRequest`, `ConsolePhone`, `OnboardingWizardStep`,
    `OnboardingStepInput`;
  - System Admins: `PlatformVerification`, `PlatformVerificationDetail`, `VerificationReviewRequest`,
    `OnboardingFunnelStep`, `ONBOARDING_FUNNEL_STEPS`, `OnboardingCount`, `PlatformOnboardingMetrics`,
    `PlatformOnboardingMetricsQuery`, `PlatformAccountQuery`, `PlatformAccountLimit`,
    `PlatformAccountLimitInput`, `IdentityDataAlert`, `IdentityDataAlertResolution`,
    `IdentityAccessQuery`, `IdentityAccessReport`.
- In `console.ts` (#241): `OrganizationApplicationCreated`, `ApplicationCheckInput`, `ApplicationCheck`;
  the organization and its application gain `termsUrl`, `description`, `address`, `website` and
  `verificationStatus`. `system-users.ts`: an identity's organization gains `logoUrl`.
- Organizations made before eKYC are verified before the console uses them: `VERIFICATION_REQUIRED`
  and `VerificationRequiredError` (403 `{ code, message, verificationStatus }` for any console request
  to an active organization that isn't `VERIFIED`, except its own verification), and an identity's
  organization's `verificationStatus`.
- `MIN_SUSPENSION_NOTICE_DAYS` (5): a suspension is at once (0 days, the at-once reasons only) or gives
  5–30 days' notice; 1–4 days is a 400 (Law on E-commerce 122/2025/QH15, Art. 17.2.g).
- `OneTimeCodePurpose` `CONSOLE_PHONE_VERIFY`: a console user's own phone code, apart from a
  customer's `PHONE_VERIFY`.
- A code from the console user's own sign-in email before changes that affect customers (#229):
  `EmailCodeSent`, `EmailCodeCheck`, `EmailCodeVerified`, `EmailCodeRequiredError`,
  `EMAIL_CODE_REQUIRED` and `EMAIL_CODE_WINDOW_MS`, for `POST …/verification-code` and
  `POST …/verification`. A guarded change without an open window is a 403 with
  `code: 'EMAIL_CODE_REQUIRED'`.
- `OneTimeCodePurpose` `SENSITIVE_CHANGE`; `'smtp'` delivery.
- `ConsoleInvitation.emailDelivery` (required): `SENDING`, `SENT`, `FAILED`, or null when email isn't
  set up. `POST …/invitations/{id}/resend`.
- The Owner's own copy in Google Drive: `EvidenceDriveState`, `EvidenceDriveStatus` and
  `EvidenceDriveConnectRequest`/`EvidenceDriveConnectStart` for `GET`/`DELETE /v1/console/organizations/{id}/evidence/drive` and
  `POST …/evidence/drive/connect`.
- `EvidencePeriodSummary` gains `driveSavedAt`, `checkResult` (`EvidenceCheckResult`: `MATCH` or
  `MISMATCH`) and `checkedAt`: OctaP checks every sealed period against its seal about once a day.
  `EvidencePeriodPage` gains `changedPeriodCount` and `lastCheckedAt`.
- `SignInProfileField` gains `OCCUPATION`, `MONTHLY_INCOME` and `MARITAL_STATUS`, with
  `CustomerIncomeBand` and `CustomerMaritalStatus`. It also gains `MARKETING_EMAIL`, `MARKETING_SMS`
  and `MARKETING_ZALO`, with `MarketingChannel` (`EMAIL`, `SMS`, `ZALO`).
- `SendSignInPhoneCodeRequest` gains the profile details and `marketingEmail`, `marketingSms` and
  `marketingZalo`.
- `MemberProfile` gains `occupation`, `monthlyIncome`, `maritalStatus` and `marketingConsent`
  (`{ email, sms, zalo }`, each the time the member agreed, or null).
- `MemberPortalProgram.marketing`, and `MemberPortalMarketingRequest` / `MemberPortalMarketing` for
  `PUT /v1/me/programs/{membershipId}/marketing`.
- OctaP suspends an organization with notice (OCT-439):
  - `SuspendedOrganization` (`suspendedAt`, `notice`, `contactEmail`; never why) and
    `ConsoleIdentity.suspendedOrganizations` (required): the organizations OctaP suspended, apart
    from `organizations`.
  - `ScheduledSuspension`, on `ConsoleIdentity.organizations[]` while one is scheduled.
  - `ORGANIZATION_SUSPENSION_REASONS` / `OrganizationSuspensionReason`, `IMMEDIATE_SUSPENSION_REASONS`,
    `DEFAULT_SUSPENSION_NOTICE_DAYS` and `MAX_SUSPENSION_NOTICE_DAYS`.
  - `MemberPortalShop.status` gains `PAUSED`: a shop OctaP suspended, its points kept and shown
    (`CLOSED` is now an archived shop only). A `switch` over it needs the new case.
  - `OrganizationSuspendInput` (with `noticeDays`), `OrganizationSuspendResult`,
    `OrganizationReinstateInput` (also the cancel body) and `OrganizationSuspensionImpact`.
- Webhook events `organization.suspension_scheduled`, `organization.suspension_cancelled`,
  `organization.suspended` and `organization.reinstated`, with `OrganizationSuspensionScheduledEventData`,
  `OrganizationSuspendedEventData` and `OrganizationSuspensionEventData`, and their notification rules.
- Someone a legal representative authorized sends a company's papers for a System Admin to review by
  hand (#279): `AuthorizationPapers`, `AuthorizationPaperName` and `AuthorizationPapersRequest`, for
  `POST /v1/console/organizations/:id/verification/authorization` and
  `GET /v1/platform/verifications/:organizationId/papers/:name`. **Breaking:**
  `OrganizationVerification.authorization` and `PlatformVerification.authorization` are new required
  fields (null when none were sent); on `PlatformVerification`, once set, it also carries `files`,
  `filesDeletedAt`, `authorizedPerson` and `certificateRead`. `reviewEmail` no longer covers this path,
  only tries used up.
- AI assistant usage counts against the license (#279, #280): `LicenseLimits.assistantTokensMonthly`,
  `LicenseUsage.assistantTokensMonthly` and `PlatformLicenseUsage.assistantTokensMonthly`. **Breaking:**
  all three are new required fields, and so is `LicensePlanDto.listPriceVnd` (null when the plan
  charges what it lists); `CreateLicensePlanRequest.listPriceVnd` and `UpdateLicensePlanRequest.listPriceVnd`
  take it optionally. `LicenseUsageThreshold` and `LicenseUsageThresholdEventData.limit` gain
  `'assistantTokensMonthly'` (an exhaustive `switch` needs the new case).
- `PublicLicensePlanDto`, for `GET /v1/license-plans` with no sign-in (#280, the octap.biz/plans page):
  the active catalogue, the trial and contract-only plans, each with `purchasable`.

### Changed

- An archived organization's API keys are revoked (#19), whether a System Admin archived it or its
  closing came due: they now get 401, where a System Admin's archive used to leave them active and
  answering 403.
- `IDENTITY_CONSENT_VERSION` moved to `2026-12-19` (#279, the authorization letter's photo consent):
  a consent given to the older wording must be given again.

### Removed

- `CapChangeCode`, `GovernanceProposal.verificationCode` and the `CAP_CHANGE` purpose: the budget cap
  change uses the shared email code check.
- `externalMemberId` from `MemberProfile`, `MemberProfilePatch`, `MemberDirectoryQuery`,
  `InsightMember`, the voucher copy's `member` and `MemberCreatedEventData`. The members and
  transactions CSVs lose `pos_id`.

### Deprecated

- `CustomerSignInPhoneShare` and `ShareSignInPhoneRequest`: `POST /v1/identity/sign-in/phone/share`
  is gone. Every customer new to a business gets the phone step there.

## 0.6.10

Additive on the wire. `EvidenceArchiveStatus` gains `MISMATCH`, and `EvidenceManifest` and
`EvidenceBundle` gain a v3 member: a `switch` over any of them needs the new case.

### Added

- Evidence format v3: `EvidenceManifestV3`, `EvidenceBundleV3` and `EvidenceArchiveAnchor`. A v3
  manifest names the Walrus copies of earlier periods that reached Walrus since the last seal.
- `EvidenceHistory` and `EvidenceHistoryPeriod`, for `GET …/evidence/history`: every sealed period,
  oldest first, as one file an auditor checks end to end.
- `EvidencePeriodDetail.archive.anchoredIn`: the later period whose seal names this period's copy,
  null until one does.
- `EvidenceArchiveStatus` `MISMATCH`: the period's data no longer matched its seal when its copy was
  due, so no copy was kept.

## 0.6.9

Additive on the wire. `TraceRequestAbsent` gains a value: a `switch` over it needs an `MCP` case.
`formatVnd`, `formatPoints` and `programSummaryLines` write their text differently (see Changed).

### Added

- MCP controls for Owners (OCT-437):
  - `McpSettings`, `McpSettingsInput`, `McpOrganizationSettings` and `McpSettingsUpdated`, for
    `GET`/`PUT …/mcp-settings`: MCP on or off for the organization, writes on or off, and the caller's
    own access (`yourAccess`).
  - `McpTeamConnection` and `McpTeamConnectionList`, for `GET …/mcp/connections`: every live MCP
    connection in the organization, whoever signed in.
  - `McpPersonAccess` (`ALLOWED`, `READ_ONLY`, `BLOCKED`, also as `MCP_PERSON_ACCESS`), `McpPerson`,
    `McpPeopleList`, `McpPersonAccessInput` and `McpPersonAccessUpdated`, for `GET …/mcp/people` and
    `PUT …/mcp/people/{userId}`: each person's own MCP access, on top of the organization's settings.
  - `McpToolCallSummaryQuery`, `McpToolCallCounts` and `McpToolCallSummary`, for
    `GET …/mcp-tool-calls/summary`: calls per day, per tool and per person, and how many were refused
    or failed.
  - `McpToolCallEntry.clientName`: the name the MCP host registered with.
- `TraceRequestAbsent` `MCP`: a team member asked an AI app connected over MCP (the dashboard
  assistant too), which made the write with a console tool call. `TraceWrite.via` (`TraceVia`) names
  the app (`clientName`, e.g. "Claude Code" or "Dashboard assistant"), the `tool` and the person
  (`user`), from the request's `mcp.tool_call_made` audit row, so it stays once the tool-call list
  is trimmed. Trace by the request id MCP → Activity shows finds the write.
- `TraceWrite.actor` (`TraceActor`: `id`, `label`): who did a `CONSOLE` write. The label is the
  person's name as it is now, "Team member" when they gave none, never an email; `null` only once
  their account is deleted.

### Changed

- `formatVnd` and `formatPoints` group thousands with dots, the way OctaP writes every amount
  (`100.000 ₫`, `2.100.000`), in place of commas (`100,000 ₫`, `2,100,000`). `programSummaryLines`
  uses them, so its sentences read the same way.
- `programSummaryLines` names the Owner's figure "the expected monthly sales" ("≈ 30 days at the
  expected monthly sales", "Expected monthly sales: members spend …"), so the same lines read right
  for the Owner sending the set-up and the System Admin reviewing it.

## 0.6.8

Additive on the wire. One type change: the evidence manifest and bundle types are unions now (see Changed).

### Added

- `OrganizationTransactionQuery.credentialId`: only what one API key wrote: its earns, the
  redemptions it opened, the points its voucher claims took, and the reversals it made (also of
  another key's transaction). Read from the audit log, so a revoked key keeps its history.
- `TraceWrite.expiredRequest` (`TraceExpiredRequest`): for a write whose API call is past the
  request log's 30 days (`requestAbsent: 'EXPIRED'`), the key that made it (id, name, key prefix,
  revoked or not), the request id and when. Only the HTTP details are gone. `null` otherwise,
  or if the key's record can't be found (Core never deletes a key, only revokes it).
- `TraceWrite.sealedIn` (`TraceSealedIn`): the sealed day a write belongs to, the evidence period
  (`periodId`, `periodStart`, `periodEnd`, `SEALING` or `SEALED`) its chain confirmation falls in,
  for a link to `Audit → Sealed records`. `TraceWrite.sealedAbsent` (`TraceSealedAbsent`) says why
  it is `null`: `NOT_CONFIRMED` (not queued, pending or failed on the chain), `NOT_SEALED_YET` (its
  day is not sealed yet), or `NOT_IN_LEDGER` (a write that never goes to the chain: an
  expiry, a 0-point earn, a reversal of what never landed; or a voucher grant or use confirmed on a
  day sealed as v1, before vouchers were sealed).
- Evidence format v2: `EvidenceManifestV2` (`octap.evidence.manifest/v2`) adds a `vouchers`
  section, and `EvidenceBundleV2` (`octap.evidence/v2`) its `vouchers` facts
  (`EvidenceVoucherFact`, kind `EvidenceVoucherFactKind`: `GRANT`, `CLAIM`, `USE`, `REFUND`). The
  ledger and audit sections are unchanged. New periods are sealed as v2; periods sealed before keep
  v1 and still verify.
- `EvidencePeriodSummary.voucherCount` (and so `EvidencePeriodDetail`): voucher facts sealed, `null`
  on a v1 period.

### Changed

- `EvidenceManifest` and `EvidenceBundle` are now unions of their v1 and v2 forms
  (`EvidenceManifestV1`/`EvidenceBundleV1` are the former types). Narrow on `format` to read
  `vouchers`. Code that only reads the v1 fields compiles unchanged.

## 0.6.7

Breaking for anyone reading `refusals` on `signer.refused_repeatedly`: the field is renamed.

### Changed

- `SignerRefusedRepeatedlyEventData.refusals` is now `customers`: the alert counts different customers
  refused in a day, not refusals, so one signed-in customer retrying can't raise it. It is sent when
  the fifth customer is refused.

## 0.6.6

Unions gain values: a `switch` that lists every case of `ReceiptStepKind`, `WebhookEventType` or
`InternalEventType` needs the new ones.

### Added

- Webhook event `activity.unrecognised` (`ActivityUnrecognisedEventData`): a customer's account spent
  points, claimed a voucher or used one with a transaction OctaP didn't prepare. OctaP gives back what
  was taken on its own (the points, or a replacement copy of the voucher). Ids, plus the `sender`
  and the `gasOwner` that paid for the transaction, for follow-up.
- Receipt step kinds `POINTS_SPENT_UNPREPARED` (signed by the customer, not prepared by OctaP) and
  `POINTS_RETURNED_BY_OCTAP` (OctaP giving those points back).
- Internal event `signer.refused_repeatedly` (`SignerRefusedRepeatedlyEventData`), for System Admins:
  on the fifth refusal in a day, the signing frame was asked by one of the business's own websites to
  sign something other than the transaction Core had waiting for that customer.
- Notification rules for both: `activity.unrecognised` warns the Owner and System Admins,
  `signer.refused_repeatedly` warns System Admins.

## 0.6.5

A union gains a value: a `switch` over `ReceiptVoucherStatus` that lists every case needs an
`ISSUING` branch.

### Changed

- `ReceiptVoucherStatus` gains `ISSUING`: a voucher claimed or given that the chain has not confirmed
  yet. `IN_USE` now means only a use the customer signed that the chain has not confirmed yet (it
  used to be shown for an unconfirmed claim). A client that switches over the status should handle
  `ISSUING`; the member portal shows both as "Verifying…".
- `MemberPortalActivity.orderReference` is set for purchases (`POINTS_EARNED`) only. Other lines
  carried internal references or a reversal's staff note.
- `MemberPortalProgram.shop.websiteUrl` is never a local origin, nor one another organization also
  lists.

## 0.6.4

Additive.

### Added

- Trace by one key: `TraceResult`, `Trace`, `TraceWrite`, `TraceSubject`, `TraceChoice`, `TraceQuery`,
  `TraceKeyKind`, `TraceStep`, `TraceRequestAbsent`, `TraceDeliveriesAbsent`, `TRACE_KEY_MAX_LENGTH`, for
  the console's `GET /v1/console/organizations/{id}/trace?key=`. A request id, transaction id, voucher
  copy id, serial, Sui digest or order reference, followed from its API call to the chain and its
  webhooks.

## 0.6.3

Docs only: no type changed.

### Changed

- `VoucherCopyCounts.paid` leaves out refunded copies, so `paid × pointsCost` is the points the voucher
  took in after refunds.
- `VoucherCopy.pointsPaid` says that a later refund doesn't change it.

## 0.6.2

Additive only: no type was removed or narrowed. `OpenItemKind` gains a value: a `switch` over it that
lists every case needs a `campaignApproval` branch.

### Added

- `OpenItem` kind `campaignApproval` (and `OpenItemCountsByKind.campaignApproval`), for the Owner: a
  campaign a Business Developer drafted, which only the Owner can activate (activating it is its
  approval). It waits while it is a DRAFT whose window has not passed, and carries the campaign's
  `campaignName`, `startsAt` and `endsAt`. The Owner's own drafts are not listed.

## 0.6.1

Additive only: no type was removed or narrowed.

### Added

- `MemberPortalProgram.chain` (`ReceiptChain`): the network and the customer's own `CreditAccount` id
  at that shop, so the member portal's "Double-check this balance" can read the public record from
  the customer's browser.

## 0.6.0

One constant removed: `UNFAVOURABLE_CHANGE_NOTICE_DAYS` (0.5.0), replaced by the program's own notice
period. Everything else is additive.

### Added

- Program rules over time: `ProgramRules`, `ProgramRulesVersion`, `ProgramRuleChange`, for
  `GET /v1/credits/program/rules` and the console's `GET /v1/console/organizations/{id}/program/rules`.
- The notice period: `NOTICE_DAYS` (30–90 days, default 30), `effectiveAtFor`, `expiryAtLeast`, the
  `NOTICE_DAYS_OUT_OF_RANGE` block in `checkProgramTerms`, and a notice line in `programSummaryLines`.
  Every change that gives members less waits the program's own notice period.
- Change requests `UPDATE_POINT_VALUE`, `UPDATE_POINT_EXPIRY` and `UPDATE_NOTICE_PERIOD`;
  `noticeDays` on `PROVISION_PROGRAM`.
- `ProgramTerms.noticeDays`; `pendingPointValue` is now filled.
- Webhook events `program.rules.scheduled`, `program.rules.changed` and `program.rules.failed`, with their
  console notifications.

## 0.5.5

Additive only: no type was removed or narrowed.

### Added

- `VoucherGiveInput` and `VOUCHER_GIVE_MAX_REASON_LENGTH` (500): the Owner gives one member a voucher
  from the console (`POST /v1/console/organizations/:id/vouchers/:voucherId/give`), with a reason kept
  on the copy; the audit log records `voucher.given` by id. The rules are the API grant's: stock,
  per-member limit, a live voucher and an active member. It answers a `ClaimVoucherResponse`.
- `VoucherCopyDto.reason` and `VoucherOwnershipEvidence.reason` (optional there): why the business gave a copy,
  the Owner's give reason or a reissue's. Kept on the copy by OctaP only, never on chain; the audit
  log's `voucher.given` holds ids only. Null for a claim or an API grant.

## 0.5.4

Additive only: no type was removed or narrowed. `AuditActorType` gains a value: a `switch` over it that
lists every case needs a `MEMBER` branch.

### Added

- Member portal: `MemberPortalSignInResult`, `MemberPortalProfile`, `MemberPortalShop`,
  `MemberPortalExpiring`, `MemberPortalProgram`, `MemberPortalProgramsResponse`,
  `MemberPortalActivity`, `MemberPortalActivityResponse`, `MemberPortalPhoneSharing`,
  `MemberPortalVoucher` and `MemberPortalVouchersResponse`: what `POST
  /v1/identity/portal/sign-in/complete` and the `/v1/me` routes answer. One customer's own points and
  vouchers at each shop, side by side and never added up.
- `AuditActorType` and the membership history's `actorType` gain `MEMBER`: a customer acting for
  themselves, such as stopping a shop seeing their phone number. Its `actorId` is the membership.

## 0.5.3

Additive only: no type was removed or narrowed.

### Added

- `SignerApproval`: what `POST /v1/identity/signer/approve` answers OctaP's signing frame, the digest
  its session key signs.

## 0.5.2

Additive only: no type was removed or narrowed.

### Added

- `VoucherCopyDto`, `VoucherCopyPage` and `VoucherCopyQuery`: one voucher's copies, as
  `GET /v1/rewards/vouchers/{id}/copies` returns them. Each copy names its member (id, your POS id,
  name; never contact details), how they got it (`issuedVia`: the new `VoucherCopyIssuedVia`), the
  points they paid, the order it was used on, and the Sui transactions that issued and used it
  (`claimDigest`, `useDigest`).
- `VoucherDto.copyCounts` (`VoucherCopyCounts`): on catalog reads only (list and detail), every copy
  of the voucher by status, the paid ones, and those expiring within 7 days.

## 0.5.1

Additive only: no type was removed or narrowed.

### Added

- `AssistantPageName` `'request-log'`: the console assistant can be asked beside the request log, and
  reads what that page shows, such as its period and filters.

## 0.5.0

One type narrowed: `ProgramTerms.expiryDays` and `ProgramProvisionedEventData.expiryDays` are now
`number | null` (null when points expire in months or never). Everything else is additive.

### Added

- Program terms and their bands (`program-terms`): `checkProgramTerms` returns the numbers Core refuses
  (`blocks`) and the ones that need the Owner's reason (`warnings`), shared by Core, the console and the
  admin review. With `flagReasonsProblem`, `programSummaryLines` (the plain-language summary),
  `pointsForPurchaseAmount` and `purchaseUnits` (one earn formula everywhere), `expiryMsFor` and
  `describeExpiryMs` (months or never), and the ranges, choices and notice periods as constants.
- A program's point value: `ProgramTerms.pointValueVnd` and `ProgramEvidence.pointValueVnd` (whole ₫ off one
  point is worth, 1 for every existing program), with `pendingPointValue` (always null until scheduled
  changes land).
- `ProgramTerms.expiryMonths` (null when points never expire) beside `expiryDays`.
- `PROVISION_PROGRAM` payload: `pointValueVnd`, `expiryMonths` (6–36 or null for never),
  `expectedMonthlySales` (the Owner's estimate, kept on the request only) and `flagReasons`.
  `UPDATE_EARN_RATE` payload: `flagReasons`.
- `ProgramProvisionedEventData.pointValueVnd` and `expiryMonths`.

### Changed

- `earnBps` is the % back in basis points of the purchase value: a purchase is counted in whole
  point-values, then the rate applied and rounded down (`pointsForPurchaseAmount`). With 1 point = 1 ₫ this is
  exactly the old "points per 10,000 units".
- A purchase too small to earn a whole point is a CONFIRMED earn of 0 points (`pointsEarned: 0`), no longer a 400.
- An earn rate must be above 0% and at most 50% (1–5000) at set-up and on every change.

## 0.4.4

Additive only: no type was removed or narrowed.

### Added

- `OrganizationTransactionQuery.campaignId`: only the earns that campaign boosted, on
  `GET /v1/credits/transactions` and the console's history.

## 0.4.3

Additive only: no type was removed or narrowed.

### Added

- Public receipts: `PublicReceipt` (`VoucherReceipt` or `TransactionReceipt`), with `ReceiptIssuer`,
  `ReceiptChain`, `ReceiptStep`, `ReceiptStepKind`, `ReceiptSigner` and `ReceiptVoucherStatus`. What
  `GET /v1/public/receipts/vouchers/:serialCode` and `GET /v1/public/receipts/transactions/:token`
  return: nothing personal, and who signed each step.

## 0.4.2

Additive only: no type was removed or narrowed.

### Added

- `LoyaltyTransactionDto.failureCode`: why a FAILED earn, redemption or voucher claim failed
  (`BUDGET_EXHAUSTED`, `REJECTED` or `NOT_SIGNED`, the code its `credits.earn.failed` or
  `credits.redemption.failed` event carried), and `null` on every other transaction and on one that
  failed before OctaP kept the reason. Its type is the new `TransactionFailureCode`.

## 0.4.1

Additive only: no type was removed or narrowed.

### Added

- Console sandbox types (OCT-433): `ConsoleSandboxEarnInput`, `ConsoleSandboxRedeemInput`,
  `ConsoleSandboxEarnResult`, `ConsoleSandboxRedeemResult` and `ConsoleSandboxReset`.
- `RequestLogFilters.environment` (`LIVE` or `SANDBOX`) (OCT-433).

### Changed

- The audit log docs: a Business Developer reads only API key, webhook endpoint, webhook delivery and
  sandbox reset entries, with no staff email in an actor label (OCT-433). No type changed.

## 0.4.0

Additive only: no type was removed or narrowed.

### Added

- A new customer's name at sign-up (OCT-428): `CustomerSignInPhoneRequired` gains `displayName` (the
  name on the customer, from Google, or `null`) and `SendSignInPhoneCodeRequest` gains an optional
  `displayName` (1 to 80 characters).
- New webhook events (OCT-429): `member.created`, `membership.level.changed`,
  `membership.settings.changed`, `credits.redemption.failed` and `voucher.member_expiring`, with
  `MemberCreatedEventData`, `MembershipLevelChangedEventData`, `MembershipLevelRef`,
  `MembershipSettingsChangedEventData`, `CreditsRedemptionFailedEventData`, `RedemptionFailureCode`,
  `VoucherMemberExpiringEventData` and `VOUCHER_EXPIRING_NOTICE_DAYS`. `WEBHOOK_EVENT_TYPES` lists every
  type a receiver can get. A consumer that switches on `type` should ignore types it doesn't know.
- A delivered event gains `apiVersion` (`WEBHOOK_API_VERSION`), `sequence` and `occurredAt`.
- Timestamped signatures: `WEBHOOK_SIGNATURE_HEADER` (`x-octap-webhook-signature`,
  `t=<unix seconds>,v1=<hex>[,v1=<hex>]`) and `WEBHOOK_SIGNATURE_TOLERANCE_SECONDS`.
  `WEBHOOK_LEGACY_SIGNATURE_HEADER` (`x-octap-signature`) is still sent for one release.
- Endpoint controls: `UpdateWebhookEndpointRequest` (event types and description), `eventTypes`,
  `disabledReason`, `failingSince` and `previousSecretExpiresAt` on an endpoint,
  `WEBHOOK_SECRET_GRACE_HOURS` and `WEBHOOK_AUTO_DISABLE_AFTER_HOURS`.
- Bulk replay and attempts: `ReplayWebhookDeliveriesRequest`, `ReplayWebhookDeliveriesResult`,
  `WEBHOOK_BULK_REPLAY_LIMIT`, `WebhookDeliveryAttemptDto` and `WEBHOOK_ATTEMPT_BODY_LIMIT`.
- `GET /v1/events`: `OrganizationWebhookEventDto` and `OrganizationWebhookEventPage` (`isSandbox: true`
  and always empty for a sandbox key).
- The internal `webhook.endpoint.auto_disabled` organization event (a console notification, never
  delivered) and `WebhookEndpointAutoDisabledEventData`.

## 0.3.5

Additive only: no type was removed or narrowed, so `^0.3.0` consumers pick it up as is.

### Added

- Extra points by level (OCT-411): `multiplierBps` on membership levels, templates, level inputs and a
  customer's level and next level, with `MEMBERSHIP_BASE_MULTIPLIER_BPS` and
  `MEMBERSHIP_MAX_MULTIPLIER_BPS`. `EarnPointsResponse`, `LoyaltyTransactionDto` and `credits.earned`
  gain the whole `multiplierBps` and the `level` behind the extra points (`LoyaltyTransactionLevel`).
- `LicenseExpiryNoticeEventData` gains `featuresLost` (the features the next license lacks, `[]` without
  one) and `nextPlanName`. A renewed license now still sends the 30, 7 and 1 days reminders when the next
  license drops a feature, never `GRACE` or `EXPIRED`.
- `AssistantStreamEvent` gains `{ type: 'confirmation'; confirmation: McpConfirmation }` (OCT-422): a
  change the dashboard assistant prepared, for the user to confirm or cancel. A consumer that switches
  on `type` should ignore types it doesn't know.
- `VoucherPlanPreviewRequest`, `VoucherPlanPreview` and their parts (OCT-420).
- Reissuing a used voucher (OCT-263): `ReissueVoucherRequest` and `VOUCHER_REISSUE_MAX_REASON_LENGTH`.
  `ClaimVoucherResponse` and `VoucherOwnershipDto` gain `reissuedFromOwnershipId` (`null` unless the
  voucher was reissued for a used one), and `VoucherGrantedEventData` gains it when set.
- One-time codes (OCT-423): `OneTimeCodeChannel`, `OneTimeCodePurpose`, their limits
  (`ONE_TIME_CODE_TTL_MS`, `ONE_TIME_CODE_MAX_ATTEMPTS`, `ONE_TIME_CODE_RESEND_MS`,
  `ONE_TIME_CODES_PER_HOUR`) and the System Admin test-message types (`TestMessage`, `TestMessagePage`,
  `SendTestCodeRequest`, `VerifyTestCodeRequest` and their answers).
- Phone number at sign-in (OCT-280): `CustomerSignInPhoneRequired`, `SendSignInPhoneCodeRequest`,
  `VerifySignInPhoneRequest`, `SendCustomerPhoneCodeRequest`, `ConfirmCustomerPhoneRequest`,
  `SentPhoneCode` and `CustomerPhone`. `MemberProfile` gains `phoneVerifiedAt`.
- Phone consent per business (OCT-424): `CustomerSignInPhoneShare` (`{ phoneShareRequired, phoneNumberEnding }`)
  and `ShareSignInPhoneRequest`. `MemberProfile.phoneNumber` and `phoneVerifiedAt` are null unless the customer
  shared their number with that business.

## 0.3.4

Additive only: no type was removed or narrowed, so `^0.3.0` consumers pick it up as is.

### Added

- Several vouchers with one signature (OCT-218): `PrepareVoucherUsesRequest` (`serialCodes`, 1–5)
  and `PrepareVoucherUsesResponse`; `VoucherUseItem`, `RedeemedVoucher` and `RedeemVouchersResponse`.
  `PrepareVoucherUseRequest` takes an optional `orderReference`. `PrepareVoucherUseResponse` and
  `RedeemVoucherResponse` gain `vouchers` and `orderReference`, and keep every field they had.
  `VoucherRedeemedEventData` gains `orderReference`.

## 0.3.3

Additive only: no type was removed or narrowed, so `^0.3.0` consumers pick it up as is.

### Added

- `GovernanceProposal.confirmation` (OCT-407): the organization's slug, typed by the Owner. An
  `UPDATE_EARN_RATE` and a `PROGRAM_CAP_CHANGE` that lowers the cap now need it, and then apply
  without review (created `APPROVED`); without it they are a 400. A cap increase still waits for a
  System Admin. Clients that change the earn rate must send it.
- `ConsoleChangeRequest.appliedWithoutReview`: true for a request approved on submission (a top-up
  within the cap, or one the Owner confirmed), so clients need not match `reviewReason`.

## 0.3.2

Additive only: no type was removed or narrowed, so `^0.3.0` consumers pick it up as is.

### Added

- Ledger records (OCT-328): `LedgerRecord` (`status` `PENDING`/`CONFIRMED`/`FAILED`, `digest`,
  `confirmedAt`), decided by OctaP rather than read off a row's own status. `LoyaltyTransactionDto`
  and `IssuanceBudgetTopUp` gain a `ledger` field.
- `VoucherTermsEvidence` (the publish that froze a voucher's terms, and the object holding them) and
  `VoucherOwnershipEvidence` (a member's voucher: issued, used, refunded, each a `LedgerRecord`).
- Membership levels (OCT-408). The 0.3.1 notes listed these, but the published 0.3.1 package doesn't
  contain them; 0.3.2 is the first that does.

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
