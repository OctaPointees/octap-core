import type {
  BlockApiCredentialRequest,
  UnblockApiCredentialRequest,
  EmailCodeCheck,
  VoucherPlanPreviewRequest,
  ChangeOrganizationSlugInput,
  OrganizationSlugCheckQuery,
  AnnouncementListQuery,
  SendTestCodeRequest,
  TestMessageQuery,
  VerifyTestCodeRequest,
  CreateAnnouncementInput,
  PlatformOrganizationAnalyticsQuery,
  PlatformRequestLogFilters,
  PlatformRequestLogListQuery,
  PlatformRequestLogTimeseriesQuery,
  PlatformRequestLogTailQuery,
  ConsoleCredentialInput,
  ConsoleCredentialPatch,
  ConsoleGoogleLoginInput,
  ConsoleInvitationInput,
  ConsoleStaffAccessPatch,
  ConsoleVoucherInput,
  ConsoleVoucherPatch,
  GovernanceProposal,
  GovernanceRequestListQuery,
  ConsoleChangeRequestListQuery,
  MemberDirectoryQuery,
  MemberProfilePatch,
  MemberTransactionQuery,
  OrganizationApplicationInput,
  OrganizationProfileInput,
  OrganizationSettingsInput,
  PlatformOrganizationInput,
  PlatformOrganizationListQuery,
  OrganizationReinstateInput,
  OrganizationSuspendInput,
  ReviewDecisionInput,
  ChangeRequestRejectInput,
  ActivateVoucherBatchRequest,
  CreateCampaignRequest,
  UpdateCampaignRequest,
  CampaignVouchersRequest,
  VoucherApproveInput,
  VoucherGiveInput,
  VoucherEndInput,
  VoucherRejectInput,
  RequestLogFilters,
  ConsoleSandboxEarnInput,
  ConsoleSandboxRedeemInput,
  RequestLogListQuery,
  RequestLogTailQuery,
  RequestLogTimeseriesQuery,
  AuditLogQuery,
  McpConnectionListQuery,
  McpToolCallQuery,
  McpToolCallSummaryQuery,
  McpSettingsInput,
  McpPersonAccessInput,
  EvidenceDriveConnectRequest,
  EvidenceDriveFolderRequest,
  EvidencePeriodQuery,
  MemberSegmentQuery,
  ProgramAnalyticsQuery,
  PointsExpiryQuery,
  ExportQuery,
  ExportLinkInput,
  TopMembersQuery,
  VoucherPerformanceQuery,
  MarkNotificationsReadInput,
  NotificationListQuery,
  PlatformNotificationListQuery,
  PlatformOpenItemQuery,
  TraceQuery,
} from '@octap/contracts';

// The same fields as `T`, as an anonymous object type. The console and platform services still take
// `Record<string, unknown>` and validate every field themselves, and an interface is not assignable
// to that, so controllers declare `Wire<…>`: it documents the body (and drives the OpenAPI schema)
// without promising the service anything it does not check. A line comment, not JSDoc, so it does
// not end up as the description of every generated schema.
export type Wire<T> = { [K in keyof T]: T[K] };

export type ConsoleGoogleLoginBodyDto = Wire<ConsoleGoogleLoginInput>;
export type EmailCodeCheckBodyDto = Wire<EmailCodeCheck>;
export type ConsoleVoucherBodyDto = Wire<ConsoleVoucherInput>;
export type ConsoleVoucherPatchBodyDto = Wire<ConsoleVoucherPatch>;
export type ReviewDecisionBodyDto = Wire<ReviewDecisionInput>;
export type ChangeRequestRejectBodyDto = Wire<ChangeRequestRejectInput>;
export type OrganizationSuspendBodyDto = Wire<OrganizationSuspendInput>;
export type OrganizationReinstateBodyDto = Wire<OrganizationReinstateInput>;
export type GovernanceProposalBodyDto = Wire<GovernanceProposal>;
export type GovernanceRequestListQueryDto = Wire<GovernanceRequestListQuery>;
export type ConsoleChangeRequestListQueryDto = Wire<ConsoleChangeRequestListQuery>;
export type OrganizationApplicationBodyDto = Wire<OrganizationApplicationInput>;
export type OrganizationProfileBodyDto = Wire<OrganizationProfileInput>;
export type OrganizationSettingsBodyDto = Wire<OrganizationSettingsInput>;
export type VoucherApproveBodyDto = Wire<VoucherApproveInput>;
export type VoucherRejectBodyDto = Wire<VoucherRejectInput>;
export type VoucherGiveBodyDto = Wire<VoucherGiveInput>;
export type VoucherEndBodyDto = Wire<VoucherEndInput>;
export type ActivateVoucherBatchBodyDto = Wire<ActivateVoucherBatchRequest>;
export type CreateCampaignBodyDto = Wire<CreateCampaignRequest>;
export type UpdateCampaignBodyDto = Wire<UpdateCampaignRequest>;
export type CampaignVouchersBodyDto = Wire<CampaignVouchersRequest>;
export type ConsoleStaffAccessBodyDto = Wire<ConsoleStaffAccessPatch>;
export type ConsoleInvitationBodyDto = Wire<ConsoleInvitationInput>;
export type ConsoleCredentialBodyDto = Wire<ConsoleCredentialInput>;
export type ConsoleCredentialPatchBodyDto = Wire<ConsoleCredentialPatch>;
export type ConsoleSandboxEarnBodyDto = Wire<ConsoleSandboxEarnInput>;
export type ConsoleSandboxRedeemBodyDto = Wire<ConsoleSandboxRedeemInput>;
export type MemberDirectoryQueryDto = Wire<MemberDirectoryQuery>;
export type MemberProfilePatchBodyDto = Wire<MemberProfilePatch>;
export type MemberTransactionQueryDto = Wire<MemberTransactionQuery>;
export type PlatformOrganizationListQueryDto = Wire<PlatformOrganizationListQuery>;
export type PlatformOrganizationBodyDto = Wire<PlatformOrganizationInput>;
export type RequestLogListQueryDto = Wire<RequestLogListQuery>;
export type RequestLogFiltersQueryDto = Wire<RequestLogFilters>;
export type RequestLogTailQueryDto = Wire<RequestLogTailQuery>;
export type RequestLogTimeseriesQueryDto = Wire<RequestLogTimeseriesQuery>;
export type TraceQueryDto = Wire<TraceQuery>;
export type AuditLogQueryDto = Wire<AuditLogQuery>;
export type BlockApiCredentialBodyDto = Wire<BlockApiCredentialRequest>;
export type UnblockApiCredentialBodyDto = Wire<UnblockApiCredentialRequest>;
export type McpConnectionListQueryDto = Wire<McpConnectionListQuery>;
export type McpToolCallQueryDto = Wire<McpToolCallQuery>;
export type McpToolCallSummaryQueryDto = Wire<McpToolCallSummaryQuery>;
export type McpSettingsBodyDto = Wire<McpSettingsInput>;
export type McpPersonAccessBodyDto = Wire<McpPersonAccessInput>;
export type EvidenceQueryDto = Wire<EvidencePeriodQuery>;
export type EvidenceDriveConnectBodyDto = Wire<EvidenceDriveConnectRequest>;
export type EvidenceDriveFolderBodyDto = Wire<EvidenceDriveFolderRequest>;
export type ProgramAnalyticsQueryDto = Wire<ProgramAnalyticsQuery>;
export type PointsExpiryQueryDto = Wire<PointsExpiryQuery>;
export type ExportQueryDto = Wire<ExportQuery>;
export type ExportLinkBodyDto = Wire<ExportLinkInput>;
export type TopMembersQueryDto = Wire<TopMembersQuery>;
export type MemberSegmentQueryDto = Wire<MemberSegmentQuery>;
export type VoucherPerformanceQueryDto = Wire<VoucherPerformanceQuery>;
export type VoucherPlanBodyDto = Wire<VoucherPlanPreviewRequest>;
export type PlatformOrganizationAnalyticsQueryDto = Wire<PlatformOrganizationAnalyticsQuery>;
export type PlatformRequestLogFiltersQueryDto = Wire<PlatformRequestLogFilters>;
export type PlatformRequestLogListQueryDto = Wire<PlatformRequestLogListQuery>;
export type PlatformRequestLogTimeseriesQueryDto = Wire<PlatformRequestLogTimeseriesQuery>;
export type PlatformRequestLogTailQueryDto = Wire<PlatformRequestLogTailQuery>;
export type NotificationListQueryDto = Wire<NotificationListQuery>;
export type PlatformNotificationListQueryDto = Wire<PlatformNotificationListQuery>;
export type PlatformOpenItemQueryDto = Wire<PlatformOpenItemQuery>;
export type MarkNotificationsReadBodyDto = Wire<MarkNotificationsReadInput>;
export type OrganizationSlugCheckQueryDto = Wire<OrganizationSlugCheckQuery>;
export type ChangeOrganizationSlugBodyDto = Wire<ChangeOrganizationSlugInput>;
export type CreateAnnouncementBodyDto = Wire<CreateAnnouncementInput>;
export type AnnouncementListQueryDto = Wire<AnnouncementListQuery>;
export type TestMessageQueryDto = Wire<TestMessageQuery>;
export type SendTestCodeBodyDto = Wire<SendTestCodeRequest>;
export type VerifyTestCodeBodyDto = Wire<VerifyTestCodeRequest>;
