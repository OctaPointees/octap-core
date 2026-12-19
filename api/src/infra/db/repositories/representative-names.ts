/** A name for comparing: no diacritics, one space, upper case (as a CCCD prints it). */
export const comparableName = (name: string) =>
  name
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .replace(/đ/gi, 'D')
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase();

/**
 * Whether `name` is one of the legal representatives: a company may have several (Law on Enterprises
 * 2020, Art. 12). Compared as a CCCD prints names.
 */
export function isListedRepresentative(name: string | null | undefined, representatives: string[]): boolean {
  if (!name?.trim()) return false;
  const wanted = comparableName(name);
  return representatives.some((representative) => comparableName(representative) === wanted);
}
