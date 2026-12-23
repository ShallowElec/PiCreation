/**
 * What an engine or platform said of a failure in its own words (plugin-api's `RunError.said`), nearly always English
 * and written for people who read a console. The log gets it as it came; a page gets it behind 「详情」, without what it
 * may tell of the computer and its owner.
 */
import { homedir, tmpdir } from 'node:os'
import { withoutPaths } from './withoutPaths'

/** The most of it that is kept: its end, as a traceback ends in its reason. */
const SAID_MAX = 4_000

/** `said` as a plugin's process handed it over, which says what it likes; undefined for none. */
export function saidBy(said: unknown): string | undefined {
  const text = typeof said === 'string' ? said.trim() : ''
  if (text.length <= SAID_MAX) return text || undefined
  // From a line's start where there is one, else a word's: half a path would not be known for one.
  const end = text.slice(2 - SAID_MAX)
  return end.includes('\n') ? `…${end.slice(end.indexOf('\n'))}` : end.replace(/^\S*/, '…')
}

/** What `error` carries of an engine's own words (`PluginError`, `RunFailure`). */
export function saidOf(error: unknown): string | undefined {
  return error instanceof Error && 'said' in error && typeof error.said === 'string' ? error.said : undefined
}

/**
 * `said` as a page may show it: each path cut to its last part, those of `folders` to no name at all, the query of each
 * address left out, which signs it, and what stands after `Bearer`, `token=` and the like.
 */
export function shownSaid(said: string, folders: readonly string[]): string {
  const bare = said
    .replace(/(\bhttps?:\/\/[^\s"'<>?]+)\?[^\s"'<>]*/gi, '$1?…')
    .replace(/\bBearer\s+[^\s"']+/gi, 'Bearer ••••')
    .replace(/\b((?:[a-z]+[_-])*(?:token|api[_-]?key|secret|password))(["']?\s*[=:]\s*["']?)[^\s"',;]+/gi, '$1$2••••')
  return withoutPaths(bare, [homedir(), tmpdir(), ...folders])
}
