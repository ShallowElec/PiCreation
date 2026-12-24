/**
 * Pictures from the web, fetched by the kernel: a page pastes or drops an image's address, and the kernel, which may
 * run on another machine than the page, gets the bytes itself. Only http and https, within a size and a time limit;
 * what comes back must be a picture, which a GIF, AVIF, HEIF or TIFF becomes by turning into a PNG of its first frame.
 */
import { loadSharp } from './loadSharp'
import { relabelled } from './shared/aiLabel'
import { statusProblem } from './shared/http'
import { saying } from './shared/reason'

export interface FetchLimits {
  /** The most bytes taken; a larger picture is refused, by its Content-Length or as it arrives. */
  maxBytes: number
  /** How long the whole fetch may take, in ms. */
  timeoutMs: number
}

const FETCH_LIMITS: FetchLimits = { maxBytes: 50 * 2 ** 20, timeoutMs: 30_000 }

/** Formats a project stores as they are, by their first bytes. */
const stored = (b: Uint8Array) =>
  (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) ||
  (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) ||
  (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50)

/** Formats sharp reads that a project does not store; SVG is left out, since it is a document that may name other files. */
const CONVERTED = new Set(['gif', 'heif', 'avif', 'tiff'])

const MB = (bytes: number) => `${Math.round(bytes / 2 ** 20)} MB`

/** The picture at `url` as PNG, JPEG or WebP bytes, or an error in words for the user. */
export async function fetchPicture(url: string, limits: FetchLimits = FETCH_LIMITS): Promise<Uint8Array> {
  let address: URL
  try {
    address = new URL(url)
  } catch {
    throw new Error('这不是一个有效的网址')
  }
  if (address.protocol !== 'http:' && address.protocol !== 'https:') throw new Error('只能从 http 或 https 地址导入图片')
  const signal = AbortSignal.timeout(limits.timeoutMs)
  // The time limit covers the whole download, so it is said the same whether it ran out before the reply or during it.
  const timedOut = (error: unknown): never => {
    if (signal.aborted) throw new Error(`图片在 ${limits.timeoutMs / 1000} 秒内没有下载完`)
    throw error
  }
  const response = await fetch(address, { redirect: 'follow', signal }).catch((error: unknown) =>
    timedOut(new Error(saying('图片下载失败', error), { cause: error })),
  )
  if (!response.ok || !response.body) throw new Error(`图片下载失败：${statusProblem(address.host, response.status)}`)
  const type = response.headers.get('content-type') ?? ''
  if (type && !type.startsWith('image/') && !type.startsWith('application/octet-stream')) {
    await response.body.cancel()
    throw new Error('这个地址不是图片')
  }
  const tooBig = `图片超过 ${MB(limits.maxBytes)}，没有导入`
  if (Number(response.headers.get('content-length')) > limits.maxBytes) {
    await response.body.cancel()
    throw new Error(tooBig)
  }
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for await (const chunk of response.body) {
      size += chunk.byteLength
      if (size > limits.maxBytes) throw new Error(tooBig)
      chunks.push(chunk)
    }
  } catch (error) {
    timedOut(error)
  }
  const bytes = Buffer.concat(chunks)
  if (stored(bytes)) return new Uint8Array(bytes)
  const sharp = await loadSharp()
  const format = await sharp(bytes)
    .metadata()
    .then((m) => m.format as string)
    .catch(() => null)
  if (!format || !CONVERTED.has(format)) throw new Error('这个地址不是 PNG、JPEG、WebP、GIF 或 AVIF 图片')
  return new Uint8Array(await relabelled(await sharp(bytes).autoOrient().png().toBuffer(), bytes))
}
