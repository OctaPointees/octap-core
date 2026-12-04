import type {
  MembershipHistoryQuery,
  MembershipSettingsInput,
  MyMembershipInput,
  SetMembershipLevelInput,
} from '@octap/contracts';
import type { Wire } from './console.dto.js';

export type MembershipSettingsBodyDto = Wire<MembershipSettingsInput>;
export type SetMembershipLevelBodyDto = Wire<SetMembershipLevelInput>;
export type MyMembershipBodyDto = Wire<MyMembershipInput>;
export type MembershipHistoryQueryDto = Wire<MembershipHistoryQuery>;
