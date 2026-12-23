/**
 * Why a runtime, a Python environment or a package could not be installed, for the person: a sentence in Chinese that
 * says what to do, and the words it came in, uv's or the system's in English, which stay behind 详情 and in the log.
 */
import { withoutPaths } from './withoutPaths'

export interface InstallFailure {
  problem: string
  /** The words it came in, their folders cut; absent where the failure was told in a sentence already. */
  details?: string
}

/** What uv said on failing, line by line, so that a resolution that has no answer can be told from a failed fetch. */
export class UvError extends Error {
  readonly lines: string[]

  constructor(command: string, lines: string[], code: number | null) {
    super(lines.join('\n') || `uv ${command} failed${code === null ? '' : ` with code ${code}`}`)
    this.lines = lines
  }
}

/**
 * The sentence for each kind of failure, by what uv, Node or the system says of it; the first that fits is told, so what
 * caused a failed fetch goes before the fetch. Windows says a full disk (112) in the system's language, the code alike.
 */
const SENTENCES: readonly [RegExp, string][] = [
  [
    /error sending request|\(connect\)|connect error|dns error|connection (?:refused|reset|closed)|time(?:d )?out|body error|decoding response|fetch failed|\b(?:ECONN\w+|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE|EHOSTUNREACH|ENETUNREACH|UND_ERR_\w+)\b/i,
    '无法连接下载源：检查网络或代理后重试',
  ],
  [/no space left|\(os error 112\)/i, '磁盘空间不足，腾出空间后重试'],
  [/permission denied|operation not permitted|read-only file system|access is denied/i, '没有写入数据文件夹的权限'],
  [/(?:hash|checksum) mismatch/i, '下载的文件校验失败：重试或换源'],
  [/\bHTTP (?:status \w+ error \()?(?:5\d\d|429)\b/, '下载源暂时出错：稍后重试或换源'],
  [/\bHTTP (?:status \w+ error \()?4\d\d\b/, '下载源没有返回文件：换源重试'],
  [/No solution found|no wheels with a matching|No download found/i, '没有适合此系统的软件包：更新系统或 PiCreation 后重试'],
  [/Failed to (?:fetch|download)/i, '无法从下载源下载：检查网络或换源后重试'],
]

/** A Windows path up to its last part, which `withoutPaths` leaves. */
const WINDOWS_FOLDERS = /\b[a-z]:\\(?:[^\\:`"\n]+\\)*/gi

/** The words of `error`, those of what caused it after them. */
const wordsOf = (error: unknown): string =>
  error instanceof Error ? [error.message, ...(error.cause === undefined ? [] : [wordsOf(error.cause)])].join('\n') : String(error)

/** `error` for the person, with `otherwise` for a failure none of the sentences fits. */
export function installFailure(error: unknown, otherwise: string): InstallFailure {
  const told =
    error instanceof Error && !(error instanceof UvError) && !('syscall' in error) && /\p{Script=Han}/u.test(error.message)
      ? error
      : undefined
  if (told && told.cause === undefined) return { problem: told.message }
  const words = wordsOf(told ? told.cause : error)
  return {
    problem: told?.message ?? SENTENCES.find(([said]) => said.test(words))?.[1] ?? otherwise,
    details: withoutPaths(words, []).replace(WINDOWS_FOLDERS, ''),
  }
}
