/**
 * A team member's name for readers who must not see emails (developers). Sign-in stores the email
 * as the name when the Google account has none, so a name that is the email, or holds an `@`, is
 * shown as "Team member" too.
 */
export function teamLabel(user: { fullName: string; email: string }): string {
  const name = user.fullName.trim();
  return !name || name.includes('@') || name.toLowerCase() === user.email.toLowerCase() ? 'Team member' : name;
}
