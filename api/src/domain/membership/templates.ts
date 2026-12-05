import type { MembershipTemplateDto } from '@octap/contracts';

/**
 * The four starting points. They are copied into an organization's own rows, never read back from here.
 * They give no extra points: extra points use up the issuance budget faster, so the Owner opts in.
 */
export const MEMBERSHIP_TEMPLATES: MembershipTemplateDto[] = [
  {
    rule: 'POINTS_EARNED',
    downgrade: 'NEVER',
    levels: [
      { name: 'Silver', target: 1_000, multiplierBps: 10_000 },
      { name: 'Gold', target: 5_000, multiplierBps: 10_000 },
      { name: 'Platinum', target: 20_000, multiplierBps: 10_000 },
    ],
  },
  {
    rule: 'MONEY_SPENT',
    downgrade: 'YEARLY',
    levels: [
      { name: 'Silver', target: 2_000_000, multiplierBps: 10_000 },
      { name: 'Gold', target: 10_000_000, multiplierBps: 10_000 },
      { name: 'Platinum', target: 30_000_000, multiplierBps: 10_000 },
    ],
  },
  {
    rule: 'PURCHASE_COUNT',
    downgrade: 'YEARLY',
    levels: [
      { name: 'Silver', target: 5, multiplierBps: 10_000 },
      { name: 'Gold', target: 20, multiplierBps: 10_000 },
      { name: 'Platinum', target: 50, multiplierBps: 10_000 },
    ],
  },
  {
    rule: 'MANUAL',
    downgrade: 'NEVER',
    levels: [
      { name: 'Silver', target: null, multiplierBps: 10_000 },
      { name: 'Gold', target: null, multiplierBps: 10_000 },
      { name: 'VIP', target: null, multiplierBps: 10_000 },
    ],
  },
];
