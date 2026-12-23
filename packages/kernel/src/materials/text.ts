/** Text as the index of a 素材库 holds it, to look in and to sort by. */

/**
 * Text as searches compare it: full-width letters as the plain ones, all in lower case, and Latin, Greek and Cyrillic ones
 * without their accents, which many people do not type. The marks of kana are others, and stay: が is another sound than か.
 */
export const folded = (text: string): string =>
  text
    .normalize('NFKC')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .normalize('NFC')

/**
 * What the index keeps of the prompt a file names, and what a search looks in of any: nobody writes a longer one, but a
 * file may hold one of many megabytes, which takes seconds to enter.
 */
export const keptOf = (prompt: string): string => prompt.slice(0, 20_000).replace(/[\uD800-\uDBFF]$/, '')

/** What names are written in, from one character to another: letters, signs, kana, Chinese and emoji. */
const WRITTEN = [
  [0x20, 0x52f],
  [0x2000, 0x2bff],
  [0x3000, 0x30ff],
  [0x4e00, 0x9fff],
  [0x1f300, 0x1faff],
] as const
/** The words of which the collator sorts the first character by another sound than it has by itself. */
const WORDS = ['沈阳', '藏文', '重庆']
const PARTS = new RegExp(`[0-9]+|${WORDS.join('|')}|[^0-9]`, 'gu')
/** What stands for the nth of them all in a key. There are half as many as fit before those that stand for no character. */
const placed = (n: number) => String.fromCharCode(0x100 + n)
let places: Map<string, string> | undefined

/** All of those in the order people look for them, Chinese by its sound. */
function inOrder(): Map<string, string> {
  const characters = WRITTEN.flatMap(([from, to]) => Array.from({ length: to - from + 1 }, (_, n) => String.fromCodePoint(from + n)))
  const sorted = [...characters, ...WORDS].sort(new Intl.Collator('zh-CN').compare)
  return new Map(sorted.map((part, n) => [part, placed(n)]))
}

/**
 * What a list has `name` sorted by, as SQLite knows no order but that of the characters' numbers, and the collator only
 * compares: each character by its place, numbers by their value.
 */
export function sortKey(name: string): string {
  const known = (places ??= inOrder())
  return folded(name).replace(PARTS, (part) => {
    if (!/^[0-9]/.test(part)) return known.get(part) ?? placed(known.size) + part
    const digits = part.replace(/^0+/, '')
    return known.get('0')! + placed(digits.length) + digits
  })
}
