/**
 * Large-file downloads that survive a dropped connection, a quit app or a power cut: the file is fetched in Range
 * chunks, a few at a time, into `<target>.part`, and the chunks already written are listed in `<target>.part.json`, so
 * a new attempt fetches only what is missing. Every URL must serve the same bytes (mirrors of one file); a chunk that
 * fails is tried again from the next URL. The finished file is checked against its SHA-256 before it takes its name.
 * Shared by the kernel, whose download queue runs it, and the plugin host, where plugins reach it through their
 * context's `net.download`.
 */
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { setGlobalProxyFromEnv } from 'node:http'
import { dirname } from 'node:path'

export interface FileToFetch {
  /** Mirrors of the same file, tried in turn. */
  urls: string[]
  target: string
  /** Bytes; asked of the server when not given. */
  size?: number
  sha256?: string
  /** Sent with every request, e.g. Authorization. */
  headers?: Record<string, string>
}

export interface DownloadOptions {
  /** Bytes per Range request; the part file's map is only reused by a download with the same. */
  chunk?: number
  /** Waits as long as receiving `bytes` more should take, to keep within a bandwidth limit. */
  throttle?(bytes: number): Promise<void>
}

const CHUNK = 16 * 2 ** 20
const PARALLEL = 3
/** Multi-gigabyte downloads over home connections see resets and mirror hiccups; each chunk gets this many tries. */
const ATTEMPTS = 5

interface Progress {
  size: number
  chunk: number
  sha256?: string
  done: number[]
}

export async function sha256Of(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

/** The file's size from the first mirror that answers, or null when it does not say. */
async function sizeOf(file: FileToFetch, signal: AbortSignal): Promise<number | null> {
  for (const [i, url] of file.urls.entries()) {
    try {
      const response = await fetch(url, { method: 'HEAD', headers: file.headers ?? {}, redirect: 'follow', signal })
      const length = Number(response.headers.get('content-length'))
      return response.ok && length > 0 ? length : null
    } catch (error) {
      if (signal.aborted || i === file.urls.length - 1) throw error
    }
  }
  return null
}

let unsetProxy: (() => void) | undefined

/**
 * Sends every request this process makes through `proxy` (an http or https address), or straight out when it is
 * empty. Requests to this machine never go through it.
 */
export function useProxy(proxy: string): void {
  unsetProxy?.()
  unsetProxy = proxy ? setGlobalProxyFromEnv({ HTTP_PROXY: proxy, HTTPS_PROXY: proxy, NO_PROXY: 'localhost,127.0.0.1,::1' }) : undefined
}

/** A file of unknown size cannot be fetched in chunks; it comes in one piece and starts over when interrupted. */
async function whole(file: FileToFetch, signal: AbortSignal, received: (bytes: number) => void, options: DownloadOptions): Promise<void> {
  const response = await fetch(file.urls[0]!, { headers: file.headers ?? {}, redirect: 'follow', signal })
  if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`)
  const handle = await open(`${file.target}.part`, 'w')
  let bytes = 0
  try {
    for await (const piece of response.body) {
      await handle.write(piece)
      bytes += piece.byteLength
      received(bytes)
      await options.throttle?.(piece.byteLength)
    }
  } finally {
    await handle.close()
  }
}

/**
 * Fetches `file` to its target, resuming a part file left by an earlier attempt. `received` gets the bytes on disk
 * and, once known, the whole size.
 */
export async function download(
  file: FileToFetch,
  signal: AbortSignal,
  received: (bytes: number, total?: number) => void,
  options: DownloadOptions = {},
): Promise<void> {
  const part = `${file.target}.part`
  const map = `${part}.json`
  await mkdir(dirname(file.target), { recursive: true })
  const size = file.size ?? (await sizeOf(file, signal))
  if (size === null) await whole(file, signal, received, options)
  else await chunked({ ...file, size }, signal, (bytes) => received(bytes, size), options)
  if (file.sha256 && (await sha256Of(part)) !== file.sha256) {
    await rm(part, { force: true })
    await rm(map, { force: true })
    throw new Error('下载的文件校验不对（SHA-256 不符），已删掉，请重新下载')
  }
  await rename(part, file.target)
  await rm(map, { force: true })
}

async function chunked(
  file: FileToFetch & { size: number },
  signal: AbortSignal,
  received: (bytes: number) => void,
  options: DownloadOptions,
): Promise<void> {
  const chunk = options.chunk ?? CHUNK
  const part = `${file.target}.part`
  const map = `${part}.json`
  const kept = await readFile(map, 'utf8')
    .then((text) => JSON.parse(text) as Progress)
    .catch(() => null)
  const partSize = (await stat(part).catch(() => null))?.size
  const resumes = kept?.size === file.size && kept.chunk === chunk && kept.sha256 === file.sha256 && partSize !== undefined
  const progress: Progress = { size: file.size, chunk, ...(file.sha256 ? { sha256: file.sha256 } : {}), done: resumes ? kept.done : [] }
  const count = Math.ceil(file.size / chunk)
  const done = new Set(progress.done.filter((i) => i >= 0 && i < count))
  const length = (i: number) => Math.min(chunk, file.size - i * chunk)
  let bytes = [...done].reduce((sum, i) => sum + length(i), 0)
  received(bytes)
  const handle = await open(part, resumes ? 'r+' : 'w+')
  try {
    const queue = Array.from({ length: count }, (_, i) => i).filter((i) => !done.has(i))
    const fetchChunk = async (i: number, url: string) => {
      const start = i * chunk
      const end = start + length(i) - 1
      const response = await fetch(url, { headers: { ...file.headers, range: `bytes=${start}-${end}` }, redirect: 'follow', signal })
      // A server may answer a range that covers the whole file with the whole file.
      const whole = response.status === 200 && start === 0 && end === file.size - 1
      if ((response.status !== 206 && !whole) || !response.body) {
        await response.body?.cancel()
        throw new Error(`HTTP ${response.status}`)
      }
      let at = start
      try {
        for await (const piece of response.body) {
          if (at + piece.byteLength > end + 1) throw new Error('服务器发来的数据比要的多')
          await handle.write(piece, 0, piece.byteLength, at)
          at += piece.byteLength
          bytes += piece.byteLength
          received(bytes)
          await options.throttle?.(piece.byteLength)
        }
        if (at !== end + 1) throw new Error('连接断了，这一段没下完')
      } catch (error) {
        // The chunk is fetched again whole, so what it got so far no longer counts.
        bytes -= at - start
        throw error
      }
    }
    const worker = async () => {
      for (let i = queue.shift(); i !== undefined; i = queue.shift()) {
        for (let attempt = 0; ; attempt++) {
          try {
            await fetchChunk(i, file.urls[attempt % file.urls.length]!)
            break
          } catch (error) {
            if (signal.aborted) throw signal.reason
            if (attempt + 1 >= ATTEMPTS) throw error
          }
        }
        done.add(i)
        progress.done = [...done]
        await writeFile(map, JSON.stringify(progress))
      }
    }
    await Promise.all(Array.from({ length: Math.min(PARALLEL, queue.length) }, worker))
  } finally {
    await handle.close()
  }
}
