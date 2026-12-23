/**
 * What an engine or platform said of a failure in its own words (plugin-api's `RunError.said`), nearly always English
 * and written for people who read a console. A page gets it behind 「详情」 and the log, whose file people send along with
 * a problem, keeps it, both without what it may tell of the computer, its owner and their keys (`shownSaid`).
 */
import { pathCutter } from './withoutPaths'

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

const HIDDEN = '••••'
/** What stands between a name and its value, as in `a=`, `a: ` and `"a": b"`. */
const IS = String.raw`(\\*["']?\s*[:=]\s*b?)`
/** A value in quotes, which may be escaped, up to the one that closes it, which is the pattern's third group. */
const QUOTED = String.raw`(\\*["'])(?:(?!\3).)*`
const HEADER = String.raw`\b((?:proxy-)?authorization|(?:set-)?cookie)`

/** What is a secret in an engine's words, each with what stands in its place. Each finds its place in one go, as a line may be long. */
const SECRETS: readonly (readonly [RegExp, string])[] = [
  // The query of an address, which may sign it, also of one without its server, as urllib3 names it.
  [/\?(?:(?<=:\/\/[^\s"'<>?]{1,2000}\?)|(?=[\w.~%+-]{1,100}=))[^\s"'<>\x7F-\uFFFF]*/g, '?…'],
  // The login in an address.
  [/\b([a-z][a-z\d+.-]{0,15}:\/\/)[^\s/"'<>]*@/gi, `$1${HIDDEN}@`],
  // The whole of these headers: in quotes, else to the quote before the name, as in `-H 'Cookie: a=b'`, or the line's end.
  [new RegExp(HEADER + IS + QUOTED, 'gi'), `$1$2$3${HIDDEN}`],
  [new RegExp(String.raw`(["'])?${HEADER}(\s*[:=]\s*)(?!\\*["'])(?:(?:(?!\1).)+|.+)`, 'gi'), `$1$2$3${HIDDEN}`],
  [/\bBearer\s+[^\s"']+/gi, `Bearer ${HIDDEN}`],
  // What a name such as `authToken`, `HF_TOKEN` or `X-Amz-Signature` says is one.
  [
    new RegExp(
      String.raw`(?<![\w-])(X-Amz-[\w-]+|[\w-]*(?:token|secret|password|passwd|(?:api|access|secret|private)[_-]?key))${IS}(?:${QUOTED}|[^\s"',;&)}\]]+)`,
      'gi',
    ),
    `$1$2$3${HIDDEN}`,
  ],
  // Keys known by how they start: Hugging Face, OpenAI and others, GitHub, Replicate, Google, AWS, a JWT; and fal's form.
  [
    /(?<![\w-])(?:hf_[A-Za-z\d]{16,}|sk[-_](?=[\w-]*\d)[\w-]{8,}|(?:gh[opsu]|github_pat|r8)_\w{16,}|AIza[\w-]{30,}|A[KS]IA[A-Z\d]{12,}|eyJ[\w-]{8,}\.[\w-]+\.[\w-]+|[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}:[\da-f]{16,})/g,
    HIDDEN,
  ],
]

/**
 * How what an engine or plugin said is shown, on a page, to a worker's client and in the log: each path cut to its last
 * part, `folders` to no name at all, and without keys and what signs an address. The patterns are made anew only once
 * `folders` answers others, as the log takes hundreds of lines a second.
 */
export function shownWith(folders: () => readonly string[]): (said: string) => string {
  let made: { of: string; cut: (said: string) => string } | undefined
  return (said) => {
    const now = folders()
    const of = now.join('\n')
    if (made?.of !== of) made = { of, cut: pathCutter(now) }
    return made.cut(SECRETS.reduce((text, [secret, shown]) => text.replace(secret, shown), said))
  }
}

export const shownSaid = (said: string, folders: readonly string[]): string => shownWith(() => folders)(said)
