/**
 * What a failure of the system is in words for a person: one table for the kernel, the shell and the page. The system's
 * own words, English and often with a path in them, are never part of a sentence: they go behind 「详情」 and in 日志.
 */
// With its extension, as Node itself loads this file for the plugins' processes when the kernel runs from source.
import { KernelError, type ErrorCode } from './rpc.ts'

/** What a person hears when a file cannot be written as the disk of their own computer is full. */
export const NO_ROOM = '磁盘空间不足，腾出空间后重试'
/** The same on a server, and what whoever asks it for something large hears once too little of its disk is free. */
export const DISK_FULL = '服务器磁盘空间不足，请所有者腾出空间'
/** What stands for a failure there are no words for, whose own are behind 「详情」. */
export const UNKNOWN = '操作未完成，请重试'

const DENIED = '没有读写这个文件或文件夹的权限'
const IN_USE = '文件正被其他程序占用'
const CUT_OFF = '连接已断开'
const TIMED_OUT = '连接超时'
const REFUSED = '对方拒绝连接，服务可能没有运行'
const NO_NETWORK = '网络不通，请检查网络'
const NO_ADDRESS = '找不到这个地址，请检查网络'
const BAD_CERTIFICATE = '证书无效，请检查系统时间或代理设置'
const BAD_PROXY = '无法连接代理，请检查代理设置'
const PROXY_LOGIN = '代理需要登录，请检查代理的用户名和密码'
const NO_TLS = '无法建立安全连接，请检查代理设置'
const NO_PORT = '没有使用这个端口的权限，请换一个端口'
const TOO_MANY = '同时打开的文件太多，请稍后再试'
const READ_ONLY = '这个位置只能读，不能写入'

/** By the code of Node, the system, OpenSSL, undici (Node's fetch) or Chromium, whose messages say `net::` before it. */
const WORDS: Readonly<Record<string, string>> = {
  ENOENT: '找不到要用的文件或文件夹，它可能已被移走或删除',
  EACCES: DENIED,
  EPERM: DENIED,
  EROFS: READ_ONLY,
  ENOSPC: NO_ROOM,
  EDQUOT: NO_ROOM,
  EIO: '磁盘读写出错，请检查这块磁盘',
  EEXIST: '同名的文件或文件夹已经存在',
  ENOTEMPTY: '文件夹不是空的',
  EBUSY: IN_USE,
  ETXTBSY: IN_USE,
  EISDIR: '需要文件，不是文件夹',
  ENOTDIR: '需要文件夹，不是文件',
  ENAMETOOLONG: '名字太长',
  EXDEV: '不能直接移到另一块磁盘',
  EMFILE: TOO_MANY,
  ENFILE: TOO_MANY,
  // FAT32 holds no file of 4 GB.
  EFBIG: '文件太大，这块磁盘的格式存不下',
  ENOMEM: '内存不足，请关闭占用内存的程序',
  EADDRINUSE: '端口已被其他程序占用',
  EADDRNOTAVAIL: '这台机器没有这个地址，请换一个地址',
  ECONNREFUSED: REFUSED,
  ENETUNREACH: NO_NETWORK,
  EHOSTUNREACH: NO_NETWORK,
  ECONNRESET: CUT_OFF,
  EPIPE: CUT_OFF,
  UND_ERR_SOCKET: CUT_OFF,
  ETIMEDOUT: TIMED_OUT,
  UND_ERR_CONNECT_TIMEOUT: TIMED_OUT,
  UND_ERR_HEADERS_TIMEOUT: TIMED_OUT,
  UND_ERR_BODY_TIMEOUT: TIMED_OUT,
  ENOTFOUND: NO_ADDRESS,
  EAI_AGAIN: NO_ADDRESS,
  ERR_INVALID_URL: '地址无效，请检查是否输入正确',
  CERT_HAS_EXPIRED: BAD_CERTIFICATE,
  CERT_NOT_YET_VALID: BAD_CERTIFICATE,
  DEPTH_ZERO_SELF_SIGNED_CERT: BAD_CERTIFICATE,
  SELF_SIGNED_CERT_IN_CHAIN: BAD_CERTIFICATE,
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: BAD_CERTIFICATE,
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: BAD_CERTIFICATE,
  ERR_TLS_CERT_ALTNAME_INVALID: BAD_CERTIFICATE,
  // What Node's `http` says of any answer but 200 from the proxy; its fetch says it in words alone (`PROXY_SAID`).
  ERR_PROXY_TUNNEL: BAD_PROXY,
  ERR_CONNECTION_REFUSED: REFUSED,
  ERR_INTERNET_DISCONNECTED: NO_NETWORK,
  ERR_ADDRESS_UNREACHABLE: NO_NETWORK,
  ERR_CONNECTION_RESET: CUT_OFF,
  ERR_CONNECTION_CLOSED: CUT_OFF,
  ERR_CONNECTION_ABORTED: CUT_OFF,
  ERR_EMPTY_RESPONSE: CUT_OFF,
  ERR_NETWORK_CHANGED: CUT_OFF,
  ERR_TIMED_OUT: TIMED_OUT,
  ERR_CONNECTION_TIMED_OUT: TIMED_OUT,
  ERR_NAME_NOT_RESOLVED: NO_ADDRESS,
  ERR_PROXY_CONNECTION_FAILED: BAD_PROXY,
  ERR_TUNNEL_CONNECTION_FAILED: BAD_PROXY,
  ERR_CERT_AUTHORITY_INVALID: BAD_CERTIFICATE,
  ERR_CERT_COMMON_NAME_INVALID: BAD_CERTIFICATE,
  ERR_CERT_DATE_INVALID: BAD_CERTIFICATE,
}
/** OpenSSL's and Chromium's codes for one thing: what answered speaks no TLS, or none in common, as a proxy set wrongly does. */
const TLS = 'ERR_SSL_'
const byCode = (code: string): string | undefined => (Object.hasOwn(WORDS, code) ? WORDS[code] : code.startsWith(TLS) ? NO_TLS : undefined)
/** One of these codes in a text, as in "ENOENT: no such file or directory, copyfile …". */
const CODE = new RegExp(String.raw`\b(?:${Object.keys(WORDS).join('|')}|${TLS}\w+)\b`)
/** SQLite's own codes, by the low byte that its finer ones share: busy, locked, read-only. */
const SQLITE: Readonly<Record<number, string>> = { 5: IN_USE, 6: IN_USE, 8: READ_ONLY }
/** How Node's fetch tells what a proxy answered in place of letting it through. */
const PROXY_SAID = /Proxy response \((\d+)\)/
/**
 * What is quoted, and an absolute path, up to its last separator, as its folders may have spaces in their names: a name
 * in Chinese there makes no Chinese sentence.
 */
const NAMES = /(["'`]).*?\1|(?<![^\s:(=])(?:[A-Za-z]:)?[\\/](?:[^\n"'`:：]*[\\/])?\S*/g

const textOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))
const HAN = /\p{Script=Han}/u
/** Two words of English, which a name in Chinese may follow. */
const ENGLISH = /[A-Za-z] [a-z]{2,}/
/**
 * What parts a sentence, and what of a part goes up to the ending of a file with a name in Chinese, which may hold
 * spaces. A name in 「」 is in a sentence in Chinese. The run after the last such character holds no other, or a long
 * text would be read again from each of them.
 */
const PAUSE = /[\n:：,，;；。！？]/
const UP_TO_FILE = /^[^「]*\p{Script=Han}[^\s「」\p{Script=Han}]*\.[A-Za-z][A-Za-z0-9]{0,11}(?![A-Za-z0-9])/u

/** Whether `text` is a sentence in Chinese by its words, and not for a file it names, quoted or after words in English. */
function isChinese(text: string): boolean {
  const words = text.replace(NAMES, '')
  const at = words.search(HAN)
  if (at < 0) return false
  const named = ENGLISH.test(words.slice(0, at)) && !words.split(PAUSE).some((part) => HAN.test(part.replace(UP_TO_FILE, '')))
  return !named
}

/** `error`, then what lies behind it: its cause and those an `AggregateError` gathers, as deep as libraries nest them. */
function* behind(error: unknown, depth = 0): Generator<unknown> {
  yield error
  if (!(error instanceof Error) || depth === 5) return
  for (const inner of [...(error instanceof AggregateError ? (error.errors as unknown[]) : []), error.cause])
    if (inner !== undefined) yield* behind(inner, depth + 1)
}

/**
 * Whether `error` is of a full disk, or what lies behind it: a file's, also where a quota is used up, or SQLite's
 * (SQLITE_FULL, and SQLITE_IOERR_SHMSIZE where there is no room for the memory that those who have the database open share).
 */
export const isFull = (error: unknown): boolean =>
  [...behind(error)].some((e) => {
    const { code, errcode } = (e ?? {}) as { code?: unknown; errcode?: unknown }
    return code === 'ENOSPC' || code === 'EDQUOT' || errcode === 13 || errcode === 4874
  })

/** The words for `error` itself: for its code, or its own when they are a Chinese sentence, or for a code in them. */
function wordsFor(error: unknown): string | undefined {
  const { code, name, syscall, errcode } = (error ?? {}) as { code?: unknown; name?: unknown; syscall?: unknown; errcode?: unknown }
  // A port below 1024, or one that Windows keeps: no file is denied.
  if (code === 'EACCES' && syscall === 'listen') return NO_PORT
  const known =
    code === 'ERR_SQLITE_ERROR' && typeof errcode === 'number'
      ? SQLITE[errcode & 0xff]
      : typeof code === 'string'
        ? byCode(code)
        : undefined
  if (known !== undefined) return known
  // JSON.parse quotes the file, whose names may be Chinese.
  if (name === 'SyntaxError') return undefined
  // What an `AbortSignal.timeout` ends a request with.
  if (name === 'TimeoutError') return TIMED_OUT
  const text = textOf(error)
  if (isChinese(text)) return text
  const proxy = PROXY_SAID.exec(text)?.[1]
  return proxy ? (proxy === '407' ? PROXY_LOGIN : BAD_PROXY) : byCode(CODE.exec(text)?.[0] ?? '')
}

/**
 * Why `error` came about, in words for a person: its own or those for what lies behind it, or undefined when there are
 * none. A full disk is the server's with `server`, which only its owner can make room on.
 */
export function inWords(error: unknown, server = false): string | undefined {
  for (const e of behind(error)) {
    const words = wordsFor(e)
    if (words !== undefined) return server ? words.replace(NO_ROOM, DISK_FULL) : words
  }
  return isFull(error) ? (server ? DISK_FULL : NO_ROOM) : undefined
}

/** A failure whose message the app or a plugin wrote for the person: only those have a `detail`, if an empty one. */
const isOwn = (error: unknown): error is Error & { detail?: unknown } => error instanceof Error && 'detail' in error

/** What `error` carries for 「详情」. */
export const detailOf = (error: unknown): string | undefined =>
  isOwn(error) && typeof error.detail === 'string' && error.detail ? error.detail : undefined

/** What `error` says, then what lies behind it, each thing once. */
function saidBy(error: unknown): string[] {
  const said: string[] = []
  for (const e of behind(error))
    for (const text of [textOf(e), detailOf(e)]) if (text && !said.some((before) => before.includes(text))) said.push(text)
  return said
}

/** Everything `error` says, with what lies behind it, in the system's words: for 日志 and 「详情」, never for a sentence. */
export const messageOf = (error: unknown): string => saidBy(error).join(': ')

/** A failure as a person is told it: a sentence, and behind 「详情」 what the system said that the sentence leaves out. */
export interface Worded {
  message: string
  detail?: string
}

/** `error` as a person is told it; a full disk is the server's with `server`, as in `inWords`. */
export function worded(error: unknown, server = false): Worded {
  const carried = detailOf(error)
  const here = inWords(error)
  // One of these in English is for programs, which read it, or of a plugin that speaks no Chinese.
  const message = inWords(error, server) ?? (isOwn(error) ? error.message : UNKNOWN)
  const said = carried === undefined ? saidBy(error) : [carried]
  const detail = said.filter((text) => !message.includes(text) && !here?.includes(text)).join(': ')
  return { message, ...(detail && { detail }) }
}

/** `what` failed, and why where there are words for that: 「无法打开项目「灯塔」：这个位置只能读，不能写入」. */
export function saying(what: string, error: unknown, server = false): string {
  const why = inWords(error, server)
  return why === undefined ? what : `${what}：${why}`
}

/**
 * The failure of a call that says `what` failed and why (`saying`), with `error` behind it for 「详情」 and 日志. Its code
 * is that of `error` where it has one.
 */
export const because = (
  what: string,
  error: unknown,
  code: ErrorCode = error instanceof KernelError ? error.code : 'unavailable',
): KernelError => new KernelError(code, saying(what, error), { cause: error })

/** `name` as Chinese words follow it: set apart from them where it ends in Latin letters or a digit. */
export const spaced = (name: string): string => (/[\w)]$/.test(name) ? `${name} ` : name)
