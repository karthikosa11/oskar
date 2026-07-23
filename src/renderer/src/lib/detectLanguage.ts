/**
 * Best-effort language tag for a piece of text — stored alongside each
 * interaction. Uses Unicode script ranges (no dependency); defaults to 'en'
 * for Latin-script text, which covers the common case well enough for v1.
 */
export function detectLanguage(text: string): string {
  const t = text.trim()
  if (!t) return 'und'
  if (/[一-鿿]/.test(t)) return 'zh'
  if (/[぀-ヿ]/.test(t)) return 'ja'
  if (/[가-힯]/.test(t)) return 'ko'
  if (/[؀-ۿ]/.test(t)) return 'ar'
  if (/[Ѐ-ӿ]/.test(t)) return 'ru'
  if (/[ऀ-ॿ]/.test(t)) return 'hi'
  if (/[฀-๿]/.test(t)) return 'th'
  if (/[֐-׿]/.test(t)) return 'he'
  return 'en'
}
