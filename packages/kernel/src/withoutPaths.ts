/** What may not come right before a path: a character of a name or path, or the `]` of an address such as `[::1]`. */
const PATH_START = String.raw`(?<![A-Za-z0-9_.~/\]-])`
/** What ends a path wherever it is: whitespace, a quote, a bracket, a comma or a semicolon. */
const ENDS = String.raw`\s"'\`<>()[\]{},;`
/** A `:` a name goes on after, unlike the one that ends a path in `PYTHONPATH=/a:/b` or `mkdir: /a: …`. */
const INNER_COLON = String.raw`:(?![/\s]|$)`
/** CJK and full-width punctuation, which ends a path whatever script its folders are named in. */
const WIDE_PUNCTUATION = String.raw`\u2018-\u201F\u3000-\u303F\uFF00-\uFFEF`
/** What may follow a folder named itself: the end, a character no name holds, or a sentence's `.`, `!` or `?`. */
const AFTER_FOLDER = String.raw`(?=$|[^A-Za-z0-9_.~/-]|[.!?]+(?:$|[^A-Za-z0-9_~/-]))`
/** The same after the folder's trailing `/`, where text in another script would name a folder inside it. */
const AFTER_SLASH = String.raw`(?=$|[^A-Za-z0-9_.~/\x7F-\uFFFF-]|[${WIDE_PUNCTUATION}]|[.!?]+(?:$|[^A-Za-z0-9_~/-]))`

/** A character of a folder's or file's name in any script, short of CJK and full-width punctuation, which would join two paths. */
const NAMED = String.raw`(?:[^${ENDS}:/${WIDE_PUNCTUATION}]|${INNER_COLON})`
/** A character of a name in ASCII. */
const ASCII_NAMED = String.raw`(?:[^${ENDS}:/\x7F-\uFFFF]|${INNER_COLON})`

/** A word of a folder's name with spaces in it, but not one that reads as a file's ending, as in `/a/x.png and/or`. */
const WORD = String.raw`(?:(?!\.\w+ )${NAMED})+`
/**
 * The folders of a path from the first one with spaces on, as in `/mnt/Li Wei/models/x.gguf`. Only the `/` after them
 * tells them, so they count only before a file, whose ending starts with a letter: words lie between a path and a later
 * `/` as well, as in `POST /sdapi/v1/txt2img HTTP/1.1` and `but /dev/nvidia0 not in cuda/rocm`.
 */
const SPACED = String.raw`${WORD}(?: ${WORD}){1,3}/(?:${WORD}(?: ${WORD}){0,3}/)*(?=${ASCII_NAMED}*\.[A-Za-z])`

/**
 * A path in an engine's words: `/…`, `~/…`, `file:///…`, or a share's `//nas/…` and `file://nas/…`, not inside a longer
 * name or path and not the `//` of a URL. Its folders may be named in any script; its last part is ASCII, so the words
 * after it, as in `x.png失败`, are not taken for its name. A last part in another script, as in `/data/模型`, is left
 * outside it (`withoutPaths`).
 */
const PATH = String.raw`${PATH_START}(?:(?:file://[\w.-]*)?~?/(?!/)|(?<!:)//(?=[\w.-]+/))(?:(?:${NAMED}*/)+(?:${SPACED})?)?${ASCII_NAMED}*`

/** Where home folders are, on a drive of Windows too as WSL names it. */
const HOMES = String.raw`/(?:home|(?:mnt/[A-Za-z]/)?Users)`
/** A home folder named itself, whose name is its owner's: in quotes, where it may hold spaces. */
const QUOTED_HOME = String.raw`(["'])(?:[A-Za-z]:[\\/]+Users[\\/]+|${HOMES}/)[^"'\\/\n]+[\\/]*\1`
/** One on Windows without quotes: its first word and those after it that start as a name does. */
const WINDOWS_HOME = String.raw`(?<![A-Za-z0-9])(?:file:/{2,3})?[A-Za-z]:[\\/]+Users[\\/]+(?=(?<name>[^\\/:*?|<>${ENDS}${WIDE_PUNCTUATION}]+(?: [A-Z][^\\/:*?|<>${ENDS}${WIDE_PUNCTUATION}]*)*))\k<name>(?![^\\/:*?"'<>|\r\n${WIDE_PUNCTUATION}]*[\\/]+[^${ENDS}${WIDE_PUNCTUATION}])[\\/]*`
/** One elsewhere whose name starts in another script than ASCII, which `PATH` leaves outside it. */
const OTHER_HOME = String.raw`${PATH_START}(?:file://)?${HOMES}/(?=[^\x00-\x7F])${NAMED}+(?!/*${NAMED})/*`
const HOME = new RegExp(`${QUOTED_HOME}|${WINDOWS_HOME}|${OTHER_HOME}`, 'g')
/** A whole path that is a home folder or a share itself. */
const HOME_OR_SHARE = new RegExp(`^(?:${HOMES}|//[^/]+)/+[^/]+$`)
/** Where a Windows path starts: a drive or a share, `C:\\…` in Python's quotes too. */
const WINDOWS_START = String.raw`(?:(?<![A-Za-z0-9])(?:file:/{2,3})?[A-Za-z]:|(?<![^\s"'(=：])\\{2,4}[^\\/:*?"'<>|\s]+)[\\/]+`
/** A character of a Windows folder's name, which may hold spaces. */
const WINDOWS_NAMED = String.raw`[^\\/:*?"'<>|\r\n]`
/** One in a word of it, where a sentence may have begun, and up to four of these words, as `WORD` is. */
const IN_WORD = String.raw`[^\\/:*?"'<>|,;\s${WIDE_PUNCTUATION}]`
const WORDS = String.raw`(?:(?!\.\w+\s)${IN_WORD})+(?: (?:(?!\.\w+\s)${IN_WORD})+){0,3}`
/**
 * The folders of a Windows path, up to its last part: in quotes all of them. Without quotes a name with spaces in it is
 * one before a `\`, as in `C:\Users\Li Wei\`; before a `/`, which stands between words as well, it is one only when a
 * file follows, as `SPACED` has it, or when it is a person's.
 */
const WINDOWS_FOLDERS = String.raw`(?<=["'])${WINDOWS_START}(?:${WINDOWS_NAMED}+[\\/]+)*(?=${WINDOWS_NAMED}*["'])|${WINDOWS_START}(?:Users[\\/]+${WORDS}/+)?(?:${WINDOWS_NAMED}+\\+|[^\\/:*?"'<>|\s]+/+)*(?:(?:${WORDS}[\\/]+)+(?=${IN_WORD}*\.[A-Za-z]))?`
/** A path with a space in it, which only its quotes mark as one: its folders, then its last part. No ` /` or ` -`, as in a command. */
const QUOTED = String.raw`(["'])(?=[^"'\n]*\s)~?/(?:[^"'\s/]|/| (?![-/]))*/((?:[^"'\s/]| (?![-/]))+)\1`
/** Text in another script than ASCII, short of punctuation: a name, such as the last part of a path that ends before it. */
const OTHER_SCRIPT = new RegExp(String.raw`^[^\x00-\x7F${WIDE_PUNCTUATION}]$`)

/**
 * `text` without the characters of `trailing` it ends in, keeping at least its first `keep`. A loop rather than a
 * regex anchored at the end, which would scan a long run of them again from each of its characters: an engine may
 * echo a member's prompt, and a stalled worker stalls every member.
 */
function trimEnd(text: string, trailing: string, keep = 0): string {
  let end = text.length
  while (end > keep && trailing.includes(text.charAt(end - 1))) end--
  return text.slice(0, end)
}

/** What follows a Windows path that ends in a separator, which names a folder rather than what is in it. */
const FOLDER_ENDS = new RegExp(String.raw`^(?:$|[\s"',;)${WIDE_PUNCTUATION}])`)

/** What stands for a path that is one of the folders itself, whose last part, such as the owner's user name, says too much. */
const A_FOLDER = '<folder>'

/**
 * `text` with each absolute path of more than one part cut to its last part, and each that is one of `folders`, a home
 * folder or a share to `A_FOLDER`: an engine's words about a file, as in a failure, would tell the worker's clients
 * where the owner keeps things and who they are. A path of one part, as in `加载模型/VAE`, tells nothing and stays. A
 * `.`, `!` or `?` that ends a path ends the sentence, not the name. Its limits:
 * - a space in the last part of a path that is not quoted shows the words after it, one in the first part all of it, and
 *   one in a folder of a path that names no file the rest of it, as in `/media/Li Wei/disk`;
 * - the words between a path and a later file with a `/` before it go with the path, as in `in /a/b or c/d.safetensors`;
 * - any other folder shows its last part when named itself;
 * - `~user/…` is not cut.
 */
export function withoutPaths(text: string, folders: readonly string[]): string {
  return pathCutter(folders)(text)
}

/** `withoutPaths` with `folders` for any number of texts: the patterns are made once, not for each text. */
export function pathCutter(folders: readonly string[]): (text: string) => string {
  const known = [...new Set(folders.map((folder) => trimEnd(folder, '/')).filter((folder) => folder !== ''))]
    // A folder inside another goes first.
    .sort((a, b) => b.length - a.length)
  const itself = known.map((folder) => {
    const named = folder.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    // Its separators may be doubled, as in Python's quotes, and what follows a `\` is inside it.
    if (/^(?:[A-Za-z]:|\\)/.test(folder))
      return new RegExp(
        `(?<![A-Za-z0-9])${named.replace(/(?:\\\\)+/g, '[\\\\/]+')}(?![\\\\/]+[^\\s"'\\\\/:,;.)${WIDE_PUNCTUATION}])(?![A-Za-z0-9_~-])[\\\\/]*`,
        'gi',
      )
    return new RegExp(`${PATH_START}(?:file://)?${named}(?:/+${AFTER_SLASH}|${AFTER_FOLDER})`, 'g')
  })
  const paths = new RegExp(PATH, 'g')
  const windows = new RegExp(WINDOWS_FOLDERS, 'g')
  const quoted = new RegExp(QUOTED, 'g')
  return (text) => {
    // Each folder itself, first and as written, as its name may be in a script that ends a path's last part.
    const named = itself
      .reduce((cut, folder) => cut.replace(folder, A_FOLDER), text)
      .replace(HOME, (_, quote: string | undefined) => (quote ?? '') + A_FOLDER + (quote ?? ''))
      // What is left is its last part, or nothing where the text names the folder itself.
      .replace(windows, (run: string, at: number, all: string) =>
        FOLDER_ENDS.test(all.slice(at + run.length, at + run.length + 1)) ? A_FOLDER : '',
      )
      .replace(quoted, '$1$2$1')
    return named.replace(paths, (run: string, at: number) => {
      const path = trimEnd(run, '.!?')
      const after = run.slice(path.length)
      const bare = trimEnd(path.replace(/^file:(?=\/\/[^/])|^file:\/\//, ''), '/', 1)
      const parts = bare.split('/').filter((part) => part !== '' && part !== '~')
      // A path whose last part is in another script, as in `/data/模型`, ends at the `/` before it; that part stays.
      if (run.endsWith('/') && parts.length > 0 && OTHER_SCRIPT.test(named.charAt(at + run.length))) return ''
      if (known.includes(bare) || HOME_OR_SHARE.test(bare)) return A_FOLDER + after
      return parts.length < 2 ? run : parts.at(-1) + after
    })
  }
}
