/** Characters that could break a line of the app's own, reorder its text or send escape codes. */
const UNPRINTABLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu

/** Text someone else wrote, as one line of at most `max` characters, so it cannot pass for the app's own lines. */
export function plain(text: string, max: number): string {
  const chars = [...text.replace(UNPRINTABLE, ' ').replace(/\s+/gu, ' ').trim()]
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('')
}

/** The name or title `text` that someone else chose, as the app says it, in 「」 often, which it cannot end itself. */
export const nameIn = (text: string): string => plain(text, 40).replaceAll('「', '『').replaceAll('」', '』')
