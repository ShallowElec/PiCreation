import { openAsBlob } from 'node:fs'
import { open, readFile, writeFile } from 'node:fs/promises'
import { extname, join } from 'node:path'
import type { GenerateRequest, Output } from '@picreation/plugin-api'

// The kernel supplies upright PNG, JPEG and WebP files. Never send the original name or a path on this machine.
function picture(path: string) {
  const ext = extname(path).toLowerCase()
  if (ext === '.jpg' || ext === '.jpeg') return { type: 'image/jpeg', name: 'image.jpg' }
  if (ext === '.webp') return { type: 'image/webp', name: 'image.webp' }
  if (ext === '.png') return { type: 'image/png', name: 'image.png' }
  throw new Error('请使用 PNG、JPEG 或 WebP 图片')
}

export async function imageFile(path: string): Promise<File> {
  const { type, name } = picture(path)
  return new File([await openAsBlob(path)], name, { type })
}

/** A JPEG's size is in its SOF segment; WebP has three encodings for the dimensions. */
export function pictureSize(bytes: Buffer, type: string) {
  if (type === 'image/png' && bytes.length >= 24 && bytes.toString('latin1', 0, 8) === '\x89PNG\r\n\x1a\n')
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
  if (type === 'image/jpeg' && bytes[0] === 0xff && bytes[1] === 0xd8) {
    for (let i = 2; i + 9 < bytes.length && bytes[i] === 0xff;) {
      const marker = bytes[i + 1]!
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc)
        return { width: bytes.readUInt16BE(i + 7), height: bytes.readUInt16BE(i + 5) }
      i += marker === 0xff ? 1 : 2 + bytes.readUInt16BE(i + 2)
    }
  }
  if (
    type === 'image/webp' &&
    bytes.length >= 30 &&
    bytes.toString('ascii', 0, 4) === 'RIFF' &&
    bytes.toString('ascii', 8, 12) === 'WEBP'
  ) {
    const chunk = bytes.toString('ascii', 12, 16)
    if (chunk === 'VP8 ') return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff }
    if (chunk === 'VP8X') return { width: bytes.readUIntLE(24, 3) + 1, height: bytes.readUIntLE(27, 3) + 1 }
    if (chunk === 'VP8L') {
      const bits = bytes.readUInt32LE(21)
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
    }
  }
}

type Dimensions = Pick<GenerateRequest, 'width' | 'height'>

function matchReference(bytes: Buffer, type: string, match: Dimensions) {
  const size = pictureSize(bytes, type)
  if (!size || size.width !== match.width || size.height !== match.height)
    throw new Error('保留背景要求输出尺寸与第一张参考图相同，请调整尺寸或关闭保留背景')
}

export async function checkReferenceSize(path: string, match: Dimensions): Promise<void> {
  const file = await imageFile(path)
  // PNG and WebP have fixed offsets. A JPEG may have arbitrary metadata before the SOF segment.
  const header = file.type === 'image/jpeg' ? file : file.slice(0, 30)
  matchReference(Buffer.from(await header.arrayBuffer()), file.type, match)
}

export async function dataUrl(path: string, match?: Dimensions): Promise<string> {
  const { type } = picture(path)
  if (!match) return `data:${type};base64,${await readFile(path, 'base64')}`
  // Check the very bytes being sent, even if the source changed since preflight.
  const bytes = await readFile(path)
  matchReference(bytes, type, match)
  return `data:${type};base64,${bytes.toString('base64')}`
}

/** Read the PNG dimensions: a pipeline may fit the requested size to its own grid. */
export async function saveImage(dir: string, answer: Record<string, unknown>): Promise<Output> {
  const encoded: unknown = answer.b64_json ?? answer.image_b64 ?? (Array.isArray(answer.data) ? answer.data[0]?.b64_json : undefined)
  const bytes = typeof encoded === 'string' ? Buffer.from(encoded, 'base64') : undefined
  if (!bytes || bytes.length < 33 || bytes.toString('latin1', 0, 8) !== '\x89PNG\r\n\x1a\n' || bytes.toString('ascii', 12, 16) !== 'IHDR')
    throw new Error('服务没有返回 PNG 图片，请检查模型和服务日志')
  const width = bytes.readUInt32BE(16)
  const height = bytes.readUInt32BE(20)
  if (!width || !height) throw new Error('服务返回的图片尺寸无效')
  const file = join(dir, 'image.png')
  await writeFile(file, bytes)
  return { kind: 'image', file, mime: 'image/png', width, height }
}

function checkVideo(header: Buffer) {
  if (header.length < 12 || header.toString('ascii', 4, 8) !== 'ftyp') throw new Error('服务没有返回 MP4 视频，请检查服务上的任务')
}

/** Unlike an asynchronous video job, Multimodal.cpp returns an inline clip with no separate download URL. */
export async function saveClip(r: GenerateRequest, encoded: string, frames: number, fps: number, signal: AbortSignal): Promise<Output> {
  checkVideo(Buffer.from(encoded.slice(0, 16), 'base64'))
  const file = join(r.dir, 'video.mp4')
  await writeFile(file, encoded, { encoding: 'base64', signal })
  return { kind: 'video', file, mime: 'video/mp4', width: r.width, height: r.height, duration: frames / fps, fps }
}

/** Stream the MP4 to disk rather than holding an entire video in the plugin host. */
export async function saveVideo(
  r: GenerateRequest,
  info: Record<string, unknown>,
  response: Response,
  signal: AbortSignal,
): Promise<Output> {
  if (!response.body) throw new Error('视频下载为空，请检查服务上的任务')
  const file = join(r.dir, 'video.mp4')
  const handle = await open(file, 'w+')
  try {
    await handle.writeFile(response.body, { signal })
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(12), { position: 0 })
    checkVideo(buffer.subarray(0, bytesRead))
  } finally {
    await handle.close()
  }
  const size = typeof info.size === 'string' && /^([1-9]\d*)x([1-9]\d*)$/.exec(info.size)
  const width = size ? Number(size[1]) : r.width
  const height = size ? Number(size[2]) : r.height
  const fps = typeof info.fps === 'number' && info.fps > 0 ? info.fps : (r.fps ?? 24)
  const seconds = Number(info.seconds)
  const duration =
    typeof info.frames === 'number' && info.frames > 0
      ? info.frames / fps
      : seconds > 0 && Number.isFinite(seconds)
        ? seconds
        : (r.duration ?? 4)
  return { kind: 'video', file, mime: 'video/mp4', width, height, duration, fps }
}
