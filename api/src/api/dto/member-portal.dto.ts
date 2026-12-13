/** `PUT /v1/me/programs/:membershipId/marketing`: one channel's offers from this shop, on or off. */
export interface MemberPortalMarketingBodyDto {
  channel: 'EMAIL' | 'SMS' | 'ZALO';
  /** `true` to get offers from this shop on the channel; `false` to stop them. */
  consent: boolean;
}
