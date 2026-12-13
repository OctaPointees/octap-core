import { describe, expect, it } from 'vitest';
import { teamLabel } from '#infra/db/repositories/team-label.js';

describe('teamLabel', () => {
  it('shows a name, and never an email: sign-in stores the email as the name of an account with none', () => {
    expect(teamLabel({ fullName: 'Minh Tran', email: 'minh@example.com' })).toBe('Minh Tran');
    expect(teamLabel({ fullName: '  Minh  ', email: 'minh@example.com' })).toBe('Minh');
    expect(teamLabel({ fullName: 'Minh@Example.com', email: 'minh@example.com' })).toBe('Team member');
    expect(teamLabel({ fullName: 'other@example.com', email: 'minh@example.com' })).toBe('Team member');
    expect(teamLabel({ fullName: ' ', email: 'minh@example.com' })).toBe('Team member');
  });
});
