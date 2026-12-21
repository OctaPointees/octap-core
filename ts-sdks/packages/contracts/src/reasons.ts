/**
 * Reasons picked from a list (role gaps, 2026-12-21), the same way everywhere OctaP or a business
 * acts on someone else: a code from the action's list, and a note. `OTHER` needs the note.
 *
 * Who sees what: the party the action is about sees the code only when they can act on it (a key
 * that leaked can be replaced). A reason about suspected abuse stays internal: they read one plain
 * sentence instead, and the note is always internal.
 */
export interface ReasonInput<C extends string = string> {
  reasonCode: C;
  /** Up to `REASON_NOTE_MAX_LENGTH` characters; required with `OTHER`. Never shown to the other party. */
  note?: string;
}

/** The longest note a reason takes. */
export const REASON_NOTE_MAX_LENGTH = 500;

/** Why a System Admin blocked one API key. */
export const API_KEY_BLOCK_REASONS = ['KEY_EXPOSED', 'UNUSUAL_TRAFFIC', 'TERMS_VIOLATION', 'OTHER'] as const;
export type ApiKeyBlockReason = (typeof API_KEY_BLOCK_REASONS)[number];

/** The block reasons the organization is told, because it can act on them: the others stay internal. */
export const API_KEY_BLOCK_REASONS_SHOWN = ['KEY_EXPOSED'] as const satisfies readonly ApiKeyBlockReason[];

/** Why a business reverses one of its transactions from the console. */
export const REVERSAL_REASONS = ['CUSTOMER_RETURN', 'ORDER_CANCELLED', 'WRONG_ORDER', 'OTHER'] as const;
export type ReversalReason = (typeof REVERSAL_REASONS)[number];

/**
 * The reversal reasons the member is told. `OTHER` is not: they read that the transaction was
 * reversed, and the note stays the business's.
 */
export const REVERSAL_REASONS_SHOWN = [
  'CUSTOMER_RETURN',
  'ORDER_CANCELLED',
  'WRONG_ORDER',
] as const satisfies readonly ReversalReason[];

/** Why a System Admin rejects an organization's change request (role gaps, Hiếu 2026-12-21). */
export const CHANGE_REQUEST_REJECT_REASONS = [
  'DOCUMENTS_MISMATCH',
  'INCOMPLETE',
  'AGAINST_RULES',
  'SUSPECTED_FRAUD',
  'OTHER',
] as const;
export type ChangeRequestRejectReason = (typeof CHANGE_REQUEST_REJECT_REASONS)[number];

/**
 * The reject reasons the Owner is told, with the note, so they know what to fix before asking again.
 * `SUSPECTED_FRAUD` stays OctaP's: the Owner reads one plain sentence, and not the note.
 */
export const CHANGE_REQUEST_REJECT_REASONS_SHOWN = [
  'DOCUMENTS_MISMATCH',
  'INCOMPLETE',
  'AGAINST_RULES',
  'OTHER',
] as const satisfies readonly ChangeRequestRejectReason[];
