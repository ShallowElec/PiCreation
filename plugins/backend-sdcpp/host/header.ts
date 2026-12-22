/**
 * What a model file's header says of it, read by the plugin since the library opens safetensors files but not GGUF
 * ones. A GGUF file made by ComfyUI-GGUF's converter names its family under `general.architecture` (flux, wan, sd3…),
 * which sd.cpp's own conversions leave out; both keep the tensors' original names. The tensors' shapes tell variants of
 * a family apart that share its names, such as Wan's image-to-video models by their input channels, and the text
 * encoders and VAEs of one family from another's.
 */
import { open } from 'node:fs/promises'

export interface Header {
  /** A GGUF file's `general.architecture`. */
  architecture?: string
  /** Each tensor's shape, outermost first as PyTorch has it; left out when the header is longer than is read. */
  tensors?: Map<string, number[]>
}

/**
 * Far more than a diffusion model's GGUF header, a few thousand tensors. A text encoder's holds its vocabulary before
 * its tensors: 6.1 MB in UMT5-XXL's, the longest of those the models here run with; another's may be longer.
 */
const GGUF_READ = 8 * 2 ** 20
/** A header larger than this is not a real one; the safetensors format caps it at 100 MB. */
const MAX_SAFETENSORS_HEADER = 100 * 2 ** 20

async function readAt(path: string, bytes: number, position: number): Promise<Buffer> {
  const file = await open(path, 'r')
  try {
    const buffer = Buffer.alloc(bytes)
    const { bytesRead } = await file.read(buffer, 0, bytes, position)
    return buffer.subarray(0, bytesRead)
  } finally {
    await file.close()
  }
}

/** The header of the model file at `path`; null when the file is not one of `format`. */
export function readHeader(path: string, format: 'gguf' | 'safetensors'): Promise<Header | null> {
  return format === 'gguf' ? readGguf(path) : readSafetensors(path)
}

async function readSafetensors(path: string): Promise<Header | null> {
  const head = await readAt(path, 8, 0)
  if (head.length < 8) return null
  const length = Number(head.readBigUInt64LE())
  if (length < 2 || length > MAX_SAFETENSORS_HEADER) return null
  const text = await readAt(path, length, 8)
  let json: unknown
  try {
    json = JSON.parse(text.toString('utf8'))
  } catch {
    return null // not JSON: something else that happens to end in .safetensors
  }
  if (!json || typeof json !== 'object') return null
  const tensors = new Map<string, number[]>()
  for (const [name, info] of Object.entries(json as Record<string, { shape?: unknown }>)) {
    if (Array.isArray(info?.shape)) tensors.set(name, info.shape as number[])
  }
  return { tensors }
}

/** GGUF's value types, by number, with the bytes of each fixed-size one. */
const SIZES: Record<number, number> = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 }
const STRING = 8
const ARRAY = 9

/** Reads GGUF's little-endian fields in turn; one past the end of the buffer throws a RangeError. */
class Cursor {
  at = 0
  readonly buffer: Buffer

  constructor(buffer: Buffer) {
    this.buffer = buffer
  }

  u32(): number {
    const n = this.buffer.readUInt32LE(this.at)
    this.at += 4
    return n
  }

  u64(): number {
    const n = Number(this.buffer.readBigUInt64LE(this.at))
    this.at += 8
    return n
  }

  /** Moves past `bytes`, which must have been read. */
  #skip(bytes: number): number {
    const at = this.at
    if (at + bytes > this.buffer.length) throw new RangeError('past the end of what was read')
    this.at += bytes
    return at
  }

  string(): string {
    const length = this.u64()
    const at = this.#skip(length)
    return this.buffer.toString('utf8', at, at + length)
  }

  /** A value of `type`: its text, its integer, the items of an array, or undefined for another type, skipped over. */
  value(type: number): unknown {
    if (type === STRING) return this.string()
    if (type === ARRAY) {
      const of = this.u32()
      const length = this.u64()
      // Every item takes a byte at least, so a longer array runs past what was read.
      if (length > this.buffer.length - this.at) throw new RangeError('past the end of what was read')
      return Array.from({ length }, () => this.value(of))
    }
    const size = SIZES[type]
    if (size === undefined) throw new Error(`GGUF 文件头中有未知的值类型 ${type}`)
    const at = this.#skip(size)
    if (type === 4) return this.buffer.readUInt32LE(at)
    if (type === 5) return this.buffer.readInt32LE(at)
    if (type === 10) return Number(this.buffer.readBigUInt64LE(at))
    if (type === 11) return Number(this.buffer.readBigInt64LE(at))
    return undefined
  }
}

async function readGguf(path: string): Promise<Header | null> {
  const cursor = new Cursor(await readAt(path, GGUF_READ, 0))
  if (cursor.buffer.length < 24 || cursor.buffer.toString('latin1', 0, 4) !== 'GGUF') return null
  cursor.at = 4
  // Version 1 counted in 32 bits and has not been written since 2023.
  if (cursor.u32() < 2) return null
  const header: Header = {}
  try {
    const count = cursor.u64()
    const pairs = cursor.u64()
    /** ComfyUI-GGUF flattens tensors of more than 4 dimensions, such as Wan's patch embedding, and keeps their shapes. */
    const shapes = new Map<string, number[]>()
    for (let i = 0; i < pairs; i++) {
      const key = cursor.string()
      const value = cursor.value(cursor.u32())
      if (key === 'general.architecture' && typeof value === 'string') header.architecture = value
      if (key.startsWith('comfy.gguf.orig_shape.') && Array.isArray(value)) shapes.set(key.slice(22), value as number[])
    }
    const tensors = new Map<string, number[]>()
    for (let i = 0; i < count; i++) {
      const name = cursor.string()
      const rank = cursor.u32()
      if (rank > 4) throw new Error(`GGUF 文件头损坏：张量 ${name} 有 ${rank} 个维度`)
      // ggml lists dimensions innermost first.
      const dims = Array.from({ length: rank }, () => cursor.u64()).reverse()
      cursor.value(4) // its type
      cursor.value(10) // its offset
      tensors.set(name, shapes.get(name) ?? dims)
    }
    header.tensors = tensors
  } catch (error) {
    // A header longer than what was read still says what it said before, often its architecture, which comes first.
    if (!(error instanceof RangeError)) throw error
  }
  return header
}
