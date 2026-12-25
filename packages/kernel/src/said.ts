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

const HIDDEN = '••••'
/** What stands between a name and its value, as in `a=`, `a: ` and `"a": b"`. */
const IS = String.raw`(\\*["']?\s*[:=]\s*(?:b(?=\\*["']))?)`
/** A character of a value without quotes. */
const BARE = String.raw`[^\s"',;&)}\]]`
/**
 * A value: in quotes, which may be escaped and are the pattern's third group, up to the one that closes it; else a word.
 * After a colon and a space, as in `Missing token: set HF_TOKEN`, a word is one only when it looks like a key: with a
 * digit, and 6 characters at least.
 */
const VALUE = String.raw`(?:(\\*["'])(?:(?!\3)\\*[^\\\n])*|(?=${BARE})(?:(?<!:\s+)|(?=${BARE}*\d)(?=${BARE}{6}))${BARE}+)`

/**
 * What is a secret in an engine's words, each with what stands in its place. Each finds its place in one go, as a line
 * may be long. One that nothing marks as such, as in `password is hunter2`, is shown: to hide the words a person needs
 * is worse.
 */
const SECRETS: readonly (readonly [RegExp, string])[] = [
  // The query of an address, which may sign it, also of one without its server, as urllib3 names it. A job's id in it
  // stays, as that is what a person asks its platform about; and with it any plain `id=`, whatever that names, as some
  // platforms call a job's no more than that.
  [
    /\?(?!…)(?:(?<=:\/\/[^\s"'<>?]{1,2000}\?)|(?=[\w.~%+-]{1,100}=))(?:[^\s"'<>\x7F-\uFFFF]*?(?<=[?&])((?:(?:job|request|task)_?)?id=[\w-]{1,100}))?[^\s"'<>\x7F-\uFFFF]*…?/gi,
    '?$1…',
  ],
  // The login in an address.
  [/\b([a-z][a-z\d+.-]{0,15}:\/\/)[^\s/"'<>]*@/gi, `$1${HIDDEN}@`],
  // The rest of these headers, once it starts as theirs do: to the quote before the name, as in `-H 'Cookie: a=b'`, or the line's end.
  [
    /(["'])?\b((?:proxy-)?authorization\s*[:=]\s*(?=(?:Basic|Bearer|Digest|Key|Token|Api-?Key|AWS4-[\w-]+)\s)|(?:set-)?cookie\s*[:=]\s*(?=[\w.%+-]{1,100}=))(?:(?:(?!\1).)+|.+)/gi,
    `$1$2${HIDDEN}`,
  ],
  [/\bBearer\s+[^\s"']+/gi, `Bearer ${HIDDEN}`],
  // What a name such as `authToken`, `HF_TOKEN` or `X-Amz-Signature` says is one.
  [
    new RegExp(
      String.raw`(?<![\w-])(X-Amz-[\w-]+|[\w-]*(?:token|secret|password|passwd|authorization|cookie|(?:api|access|secret|private)[_-]?key))${IS}${VALUE}`,
      'gi',
    ),
    `$1$2$3${HIDDEN}`,
  ],
  // Who is at the computer: in its environment, and before its name, as in a shell's prompt. An image's digest or tag is no computer.
  [new RegExp(String.raw`(?<![\w-])(USER|USERNAME|LOGNAME)${IS}${VALUE}`, 'g'), `$1$2$3${HIDDEN}`],
  [/(?<![\w./@-])[\w.-]{1,64}(?=@(?!(?:sha\d+|latest|main|v\d[\w.]*):)(?:[a-z][\w.-]{0,253}|\d+(?:\.\d+){3}):)/gi, HIDDEN],
  // PiCreation's own access, agent and device tokens, even when quoted without a field name.
  [/p[cad]_[0-9a-f]{16}_[A-Za-z0-9_-]{43}/g, HIDDEN],
  // Keys known by how they start: Hugging Face, OpenAI and others, GitHub, Replicate, Google, AWS, a JWT; and fal's form.
  [
    /(?<![\w-])(?:hf_[A-Za-z\d]{16,}|sk[-_](?=[\w-]*\d)[\w-]{8,}|(?:gh[opsu]|github_pat|r8)_\w{16,}|AIza[\w-]{30,}|A[KS]IA[A-Z\d]{12,}|eyJ[\w-]{8,}\.[\w-]+\.[\w-]+|[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}:[\da-f]{16,})/g,
    HIDDEN,
  ],
]

/** Keep the paths a caller is allowed to see, but never return a key or a signed address. */
export const withoutSecrets = (said: string): string => SECRETS.reduce((text, [secret, shown]) => text.replace(secret, shown), said)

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
    return made.cut(withoutSecrets(said))
  }
}

export const shownSaid = (said: string, folders: readonly string[]): string => shownWith(() => folders)(said)
