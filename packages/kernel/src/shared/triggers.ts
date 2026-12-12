/**
 * A LoRA's trigger words, kept in the description itself: added when the LoRA is, dropped when it goes, and shown so
 * each can be taken out or put back. The description stays the only place they live, so an exported prompt reads as
 * any other tool would write it.
 */
import type { Choice } from '@picreation/plugin-api'
import { entryOf, type LibraryEntry } from './models'

const WORD_CHAR = /[\p{L}\p{N}_]/u

/**
 * Finds `word` on its own, in any case, with any run of spaces where it has one. An edge of the word that is a letter
 * or digit must not touch another, so `cat` is not found in `catalog`; an edge such as `>` needs no such gap.
 */
function pattern(word: string, flags = 'iu'): RegExp {
  const body = word
    .trim()
    .split(/\s+/)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('\\s+')
  const before = WORD_CHAR.test(word.trim()[0] ?? '') ? '(?<![\\p{L}\\p{N}_])' : ''
  const after = WORD_CHAR.test(word.trim().at(-1) ?? '') ? '(?![\\p{L}\\p{N}_])' : ''
  return new RegExp(`([\\s,]*)${before}${body}${after}([\\s,]*)`, flags)
}

/** Whether `prompt` has `word` in it, as a whole word in any case. */
export const hasTrigger = (prompt: string, word: string): boolean => !!word.trim() && pattern(word).test(prompt)

/** The words, trimmed, without empty ones or a second copy of one in another case. */
function distinct(words: readonly string[]): string[] {
  const seen = new Set<string>()
  return words.flatMap((w) => {
    const word = w.trim()
    const key = word.toLowerCase()
    if (!word || seen.has(key)) return []
    seen.add(key)
    return [word]
  })
}

/** `prompt` with each of `words` it lacks appended, comma-separated; the words it has, in whatever case, stay put. */
export function addTriggers(prompt: string, words: readonly string[]): string {
  const missing = distinct(words).filter((w) => !hasTrigger(prompt, w))
  if (!missing.length) return prompt
  const base = prompt.replace(/[\s,]*$/, '')
  return base ? `${base}, ${missing.join(', ')}` : missing.join(', ')
}

/**
 * `prompt` without `words`, every time each appears. The commas and spaces around a removed word close up into one
 * separator, or none at either end, so taking a word out leaves no `, ,` behind.
 */
export function dropTriggers(prompt: string, words: readonly string[]): string {
  let text = prompt
  for (const word of distinct(words)) {
    const find = pattern(word)
    // One at a time: whether a gap closes into a separator depends on what is left on both sides after the last removal.
    for (let m = find.exec(text); m; m = find.exec(text)) {
      const gap = `${m[1]}${m[2]}`
      const start = m.index === 0
      const end = m.index + m[0].length === text.length
      // A word right against other text, such as `(word:1.2)`, had no gap to close.
      const joint = start || end || !gap ? '' : `${gap.includes(',') ? ',' : ''}${gap.includes('\n') ? '\n' : ' '}`
      text = text.slice(0, m.index) + joint + text.slice(m.index + m[0].length)
    }
  }
  return text
}

/**
 * The trigger words the library's card gives LoRA `id`, found by its hash first: a member's page on a server has no
 * file of the server's, only the hash.
 */
export function loraTriggers(loras: readonly Choice[], library: LibraryEntry[], id: string): string[] {
  const choice = loras.find((l) => l.id === id)
  return (choice && entryOf(choice, library)?.card.triggerWords) ?? []
}

/** Every trigger word of the LoRAs a recipe `uses`, once each, in their order. */
export const recipeTriggers = (loras: readonly Choice[], library: LibraryEntry[], uses: readonly { id: string }[]): string[] =>
  distinct(uses.flatMap((u) => loraTriggers(loras, library, u.id)))

/**
 * The trigger words to take out of the description when a recipe's LoRAs go from `before` to `after`: those of the
 * LoRAs that went, except any a LoRA still there needs too.
 */
export function droppedTriggers(
  loras: readonly Choice[],
  library: LibraryEntry[],
  before: readonly { id: string }[],
  after: readonly { id: string }[],
): string[] {
  const kept = recipeTriggers(loras, library, after).map((w) => w.toLowerCase())
  const gone = before.filter((b) => !after.some((a) => a.id === b.id))
  return recipeTriggers(loras, library, gone).filter((w) => !kept.includes(w.toLowerCase()))
}
