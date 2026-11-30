/** A UTF-8 byte order mark: Excel then reads the file as UTF-8, so Vietnamese names show correctly. */
export const BOM = '\uFEFF';

/** A cell: text, a number, a date, or empty. */
export type Cell = string | number | Date | null | undefined;

/**
 * One CSV line (RFC 4180): cells joined by commas, each quoted when it holds a comma, a quote or a
 * line break, with quotes doubled. Text that a spreadsheet would run as a formula (starting with `=`,
 * `+`, `-`, `@`, a tab or a carriage return) gets a leading `'` first. Numbers are written as they are,
 * so a negative number stays a number. Dates are ISO 8601 in `timeZone`.
 */
export function csvLine(cells: readonly Cell[], timeZone: string): string {
  return cells.map((cell) => quote(text(cell, timeZone))).join(',') + '\r\n';
}

function text(cell: Cell, timeZone: string): string {
  if (cell === null || cell === undefined) return '';
  if (typeof cell === 'number') return Number.isFinite(cell) ? String(cell) : '';
  if (cell instanceof Date) return inTimeZone(cell, timeZone);
  return /^[=+\-@\t\r]/.test(cell) ? `'${cell}` : cell;
}

function quote(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

/** `2026-11-29T10:15:00+07:00`: the instant as the organization's clock shows it, with its offset. */
export function inTimeZone(date: Date, timeZone: string): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(date)
      .map((part) => [part.type, part.value]),
  );
  const local = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  const offsetMinutes = Math.round((local - Math.floor(date.getTime() / 1000) * 1000) / 60_000);
  const sign = offsetMinutes < 0 ? '-' : '+';
  const abs = Math.abs(offsetMinutes);
  const offset = `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${offset}`;
}
