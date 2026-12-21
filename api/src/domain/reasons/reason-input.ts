import { BadRequestException } from '@nestjs/common';
import { REASON_NOTE_MAX_LENGTH } from '@octap/contracts';

/** A reason as checked: a code from the action's list, and the note, trimmed, or null. */
export interface Reason<C extends string> {
  reasonCode: C;
  note: string | null;
}

/**
 * Reads a reason picked from a list (`ReasonInput`): `reasonCode` from `codes`, an optional `note` of
 * at most `REASON_NOTE_MAX_LENGTH` characters, required with `OTHER`. `extra` names the other fields
 * the body may carry. Throws 400 otherwise.
 */
export function readReason<C extends string>(
  input: unknown,
  codes: readonly C[],
  extra: readonly string[] = [],
): Reason<C> {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw new BadRequestException('Body must be an object');
  const body = input as Record<string, unknown>;
  const unknown = Object.keys(body).filter((key) => !['reasonCode', 'note', ...extra].includes(key));
  if (unknown.length) throw new BadRequestException(`Unknown field: ${unknown.join(', ')}`);
  if (typeof body.reasonCode !== 'string' || !(codes as readonly string[]).includes(body.reasonCode))
    throw new BadRequestException(`reasonCode must be one of ${codes.join(', ')}`);
  const note = readNote(body.note);
  if (body.reasonCode === 'OTHER' && !note) throw new BadRequestException('A note is required with OTHER');
  return { reasonCode: body.reasonCode as C, note };
}

/** An optional note: trimmed, at most `REASON_NOTE_MAX_LENGTH` characters, null when absent or blank. */
export function readNote(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new BadRequestException('note must be text');
  const note = value.trim();
  if (note.length > REASON_NOTE_MAX_LENGTH)
    throw new BadRequestException(`note must be at most ${REASON_NOTE_MAX_LENGTH} characters`);
  return note || null;
}
