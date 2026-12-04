import type { MembershipTemplateDto } from '@octap/contracts';

/** The four starting points. They are copied into an organization's own rows, never read back from here. */
export const MEMBERSHIP_TEMPLATES: MembershipTemplateDto[] = [
  {
    rule: 'POINTS_EARNED',
    downgrade: 'NEVER',
    levels: [
      { name: 'Silver', target: 1_000 },
      { name: 'Gold', target: 5_000 },
      { name: 'Platinum', target: 20_000 },
    ],
  },
  {
    rule: 'MONEY_SPENT',
    downgrade: 'YEARLY',
    levels: [
      { name: 'Silver', target: 2_000_000 },
      { name: 'Gold', target: 10_000_000 },
      { name: 'Platinum', target: 30_000_000 },
    ],
  },
  {
    rule: 'PURCHASE_COUNT',
    downgrade: 'YEARLY',
    levels: [
      { name: 'Silver', target: 5 },
      { name: 'Gold', target: 20 },
      { name: 'Platinum', target: 50 },
    ],
  },
  {
    rule: 'MANUAL',
    downgrade: 'NEVER',
    levels: [
      { name: 'Silver', target: null },
      { name: 'Gold', target: null },
      { name: 'VIP', target: null },
    ],
  },
];
