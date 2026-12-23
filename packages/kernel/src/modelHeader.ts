/**
 * What a model file's header says of it, GGUF or safetensors: the library tells by it what a file is and whether all of
 * it is there, and plugins, to whom `context.models.header` gives it, what they can run.
 *
 * A GGUF file made by ComfyUI-GGUF's converter names its family under `general.architecture` (flux, wan, sd3…), which
 * sd.cpp's own conversions leave out; both keep the tensors' original names. The tensors' shapes tell variants of a
 * family apart that share its names, such as Wan's image-to-video models by their input channels, and the text encoders
 * and VAEs of one family from another's.
 */
import { open, type FileHandle } from 'node:fs/promises'
import type { ModelFormat, ModelHeader } from '@picreation/plugin-api'

export interface Header extends ModelHeader {
  /** Whether the file is as long as its tensors take; not so for a copy or a download cut short. */
  whole: boolean
}

/**
 * Read of a GGUF file at first: far more than a diffusion model's header, a few thousand tensors. A text encoder's holds
 * its vocabulary before its tensors, 6.1 MB in UMT5-XXL's, and may be longer; more is read then.
 */
const GGUF_READ = 8 * 2 ** 20
/** A header larger than this is not a real one; the safetensors format caps it at 100 MB. */
const MAX_HEADER = 100 * 2 ** 20

/**
 * The header of the model file at `path`; null when it has none of `format`, as a web page saved under a model's name,
 * one that is damaged, or when the file ends within it, and for a format whose files are not opened.
 */
export async function readHeader(path: string, format: ModelFormat): Promise<Header | null> {
  if (format !== 'gguf' && format !== 'safetensors') return null
  const file = await open(path)
  try {
    const { size } = await file.stat()
    return format === 'gguf' ? await readGguf(file, size) : await readSafetensors(file, size)
  } finally {
    await file.close()
  }
}

async function readAt(file: FileHandle, position: number, bytes: number): Promise<Buffer> {
  const buffer = Buffer.alloc(bytes)
  const { bytesRead } = await file.read(buffer, 0, bytes, position)
  return buffer.subarray(0, bytesRead)
}

async function readSafetensors(file: FileHandle, size: number): Promise<Header | null> {
  if (size < 8) return null
  const length = Number((await readAt(file, 0, 8)).readBigUInt64LE())
  if (length < 2 || length > MAX_HEADER || 8 + length > size) return null
  let json: unknown
  try {
    json = JSON.parse((await readAt(file, 8, length)).toString('utf8'))
  } catch {
    return null // not JSON: something else that happens to end in .safetensors
  }
  if (!json || typeof json !== 'object') return null
  const { __metadata__: said, ...infos } = json as Record<string, { shape?: unknown; data_offsets?: unknown } | undefined>
  const tensors = new Map<string, number[]>()
  let end = 0
  for (const [name, info] of Object.entries(infos)) {
    tensors.set(name, Array.isArray(info?.shape) ? (info.shape as number[]) : [])
    if (Array.isArray(info?.data_offsets)) end = Math.max(end, Number(info.data_offsets[1]))
  }
  const metadata = Object.fromEntries(Object.entries(said ?? {}).filter((e): e is [string, string] => typeof e[1] === 'string'))
  return { metadata, tensors, whole: 8 + length + end <= size }
}

async function readGguf(file: FileHandle, size: number): Promise<Header | null> {
  for (let bytes = GGUF_READ; ; bytes *= 4) {
    const start = await readAt(file, 0, Math.min(bytes, size))
    try {
      return parseGguf(start, size)
    } catch (error) {
      if (error instanceof SyntaxError) return null
      if (!(error instanceof RangeError)) throw error
      if (bytes >= size || bytes >= MAX_HEADER) return null
    }
  }
}

/** GGUF's value types, by number, with the bytes of each fixed-size one. */
const VALUES: Record<number, number> = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 }
const UINT32 = 4
const INT32 = 5
const STRING = 8
const ARRAY = 9

/**
 * The bytes a block of ggml's tensor types takes, by number, and how many weights it holds: floats and integers one,
 * the quantised types a file is commonly of 32 or 256. A tensor of another type is taken to hold nothing, so a file
 * cut within its last one counts as whole.
 */
const BLOCKS: Record<number, [bytes: number, weights: number]> = {
  0: [4, 1],
  1: [2, 1],
  2: [18, 32],
  3: [20, 32],
  6: [22, 32],
  7: [24, 32],
  8: [34, 32],
  10: [84, 256],
  11: [110, 256],
  12: [144, 256],
  13: [176, 256],
  14: [210, 256],
  24: [1, 1],
  25: [2, 1],
  26: [4, 1],
  27: [8, 1],
  28: [8, 1],
  30: [2, 1],
}

/** Reads GGUF's little-endian fields in turn; one past the end of the buffer throws a RangeError. */
class Cursor {
  at = 0
  readonly #buffer: Buffer

  constructor(buffer: Buffer) {
    this.#buffer = buffer
  }

  /** Moves past `bytes`, which must have been read; where they start. */
  #skip(bytes: number): number {
    const at = this.at
    if (at + bytes > this.#buffer.length) throw new RangeError('past the end of what was read')
    this.at += bytes
    return at
  }

  u32(): number {
    return this.#buffer.readUInt32LE(this.#skip(4))
  }

  u64(): number {
    return Number(this.#buffer.readBigUInt64LE(this.#skip(8)))
  }

  string(): string {
    const length = this.u64()
    const at = this.#skip(length)
    return this.#buffer.toString('utf8', at, at + length)
  }

  /** A value of `type`: its text, its number, or the numbers of an array of int32; undefined for any other, skipped over. */
  value(type: number): unknown {
    if (type === STRING) return this.string()
    if (type === ARRAY) {
      const of = this.u32()
      const length = this.u64()
      const size = VALUES[of]
      if (size === undefined) {
        // A vocabulary is hundreds of thousands of texts, which nothing here reads.
        for (let i = 0; i < length; i++) {
          if (of === STRING) this.#skip(this.u64())
          else this.value(of)
        }
        return undefined
      }
      const at = this.#skip(length * size)
      return of === INT32 ? Array.from({ length }, (_, i) => this.#buffer.readInt32LE(at + 4 * i)) : undefined
    }
    const size = VALUES[type]
    // Where the next value starts cannot be told.
    if (size === undefined) throw new SyntaxError(`GGUF has no value type ${type}`)
    const at = this.#skip(size)
    return type === UINT32 ? this.#buffer.readUInt32LE(at) : undefined
  }
}

/**
 * The header at the start of a GGUF file of `size` bytes; throws a RangeError when it goes on past `start`, and, as
 * JSON.parse does, a SyntaxError when it is damaged.
 */
function parseGguf(start: Buffer, size: number): Header | null {
  // Version 1 counted in 32 bits and has not been written since 2023.
  if (start.length < 24 || start.toString('latin1', 0, 4) !== 'GGUF' || start.readUInt32LE(4) < 2) return null
  const cursor = new Cursor(start)
  cursor.at = 8
  const count = cursor.u64()
  const pairs = cursor.u64()
  const metadata: Record<string, string> = {}
  /** ComfyUI-GGUF flattens tensors of more than 4 dimensions, such as Wan's patch embedding, and keeps their shapes. */
  const shapes = new Map<string, number[]>()
  let align = 32
  for (let i = 0; i < pairs; i++) {
    const key = cursor.string()
    const value = cursor.value(cursor.u32())
    if (typeof value === 'string') metadata[key] = value
    if (key === 'general.alignment' && typeof value === 'number') align = value
    if (key.startsWith('comfy.gguf.orig_shape.') && Array.isArray(value)) shapes.set(key.slice(22), value as number[])
  }
  const tensors = new Map<string, number[]>()
  let end = 0
  for (let i = 0; i < count; i++) {
    const name = cursor.string()
    const rank = cursor.u32()
    if (rank > 4) throw new SyntaxError(`tensor ${name} has ${rank} dimensions`)
    // ggml lists dimensions innermost first.
    const dims = Array.from({ length: rank }, () => cursor.u64()).reverse()
    const [bytes, weights] = BLOCKS[cursor.u32()] ?? [0, 1]
    end = Math.max(end, cursor.u64() + (dims.reduce((a, b) => a * b, 1) / weights) * bytes)
    tensors.set(name, shapes.get(name) ?? dims)
  }
  // The data starts at a multiple of the alignment, and need not be there where there are no tensors.
  const data = count ? Math.ceil(cursor.at / align) * align : cursor.at
  return { metadata, tensors, whole: data + end <= size }
}
