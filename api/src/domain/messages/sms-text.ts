/** The most an SMS template leaves for a business's name: the longest template is 112 characters. */
export const SMS_NAME_MAX = 40;

/** One SMS in the GSM-7 alphabet carries 160 characters; one Vietnamese letter with a mark drops it to 70. */
export const SMS_MAX = 160;

/** What survives in a name sent by SMS: GSM-7 characters only, so the message stays one 160-character SMS. */
const UNSAFE = /[^A-Za-z0-9 .,'&()\-!?:/+@#%]/g;

/**
 * A business's name as an SMS carries it: Vietnamese marks taken off (`Tiệm Bánh Đào` → `Tiem Banh Dao`),
 * anything outside GSM-7 dropped (emoji, curly quotes), spaces collapsed, then cut to `SMS_NAME_MAX`.
 * Empty when nothing is left.
 */
export function smsName(name: string): string {
  const plain = name
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .replace(/[‘’]/g, "'")
    .replace(UNSAFE, '')
    .replace(/\s+/g, ' ')
    .trim();
  return plain.slice(0, SMS_NAME_MAX).trimEnd();
}
