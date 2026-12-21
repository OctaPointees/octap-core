/** The languages messages are written in. Vietnamese is the default: most readers are in Vietnam. */
export type Locale = 'vi' | 'en';

export const DEFAULT_LOCALE: Locale = 'vi';

/**
 * The reader's language from an `Accept-Language` header: the first of `vi` and `en` it names, in its
 * order of preference (`q`), else Vietnamese. `en-US;q=0.8, vi;q=0.9` is Vietnamese.
 */
export function localeFrom(acceptLanguage: unknown): Locale {
  if (typeof acceptLanguage !== 'string' || !acceptLanguage) return DEFAULT_LOCALE;
  const ranked = acceptLanguage
    .split(',')
    .map((part, index) => {
      const [tag = '', ...params] = part.trim().toLowerCase().split(';');
      const q = params.map((p) => p.trim()).find((p) => p.startsWith('q='));
      const weight = q === undefined ? 1 : Number(q.slice(2));
      return { language: tag.split('-')[0], weight: Number.isFinite(weight) ? weight : 0, index };
    })
    .filter((entry) => entry.weight > 0)
    .sort((a, b) => b.weight - a.weight || a.index - b.index);
  const match = ranked.find((entry) => entry.language === 'vi' || entry.language === 'en');
  return (match?.language as Locale | undefined) ?? DEFAULT_LOCALE;
}
