/** Characters that could break a line of the app's own, reorder its text or send escape codes. */
const UNPRINTABLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu

/** Text someone else wrote, as one line of at most `max` characters, so it cannot pass for the app's own lines. */
export function plain(text: string, max: number): string {
  const chars = [...text.replace(UNPRINTABLE, ' ').trim()]
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('')
}
