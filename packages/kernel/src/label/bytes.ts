/** What the readers of each kind of video and sound have in common; see file.ts. */
import type { FileHandle } from 'node:fs/promises'

/** The bytes of a file from one place up to another. */
export type Span = [from: number, to: number]

/** Part of a file to be written: bytes of its own, or a range of the file it is made from. */
export type Piece = Uint8Array | Span

/** What a file tells of itself, and how a label goes into it. */
export interface Carrier {
  /** The AI label it carries. */
  label?: string
  /** It carries content credentials (C2PA), which say how it was made and are signed over the file's bytes. */
  credentials?: boolean
  /** It says there, or a picture in its XMP, that a model made it or part of it (`saysGenerated`). */
  generated?: boolean
  /** The primary track when the same container can hold a film or sound alone. */
  trackKind?: 'audio' | 'video'
  /**
   * The seconds it lasts, as its own tables have it; of a picture none. One cut short, or not all described by what is
   * read here, says nothing rather than something wrong, and may throw why.
   */
  seconds?(): number | undefined | Promise<number | undefined>
  /**
   * Where its media is, as its own tables say: the start of the first and of the last chunk of each track; of a picture
   * all but what a label changes. Throws why when the file is not understood to its last byte: its parts do not fill it, a
   * chunk lies outside its media, or it holds something not known here, which may name places in the file.
   */
  media(): Span[]
  /** The file with `label` in it and everything else as it is; throws why when it cannot take one. */
  write(label: string): Piece[] | Promise<Piece[]>
}

/** The most read at once, far more than any table of a film takes, so a damaged size does not fill the memory. */
const MOST = 256 * 1024 * 1024

/** `length` bytes of `file` from `at`, or as many as there are. */
export async function read(file: FileHandle, at: number, length: number): Promise<Buffer> {
  if (length > MOST) throw new Error('a table too large to be one')
  const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, at)
  return buffer.subarray(0, bytesRead)
}

/** Far more parts than a film has one after another: in fragments of a frame each, half an hour has as many. */
export const PARTS = 100_000
const PAGE = 4096

/**
 * Reads the heads of the parts of `file`, of `length` bytes each and in turn, a page at a time: a damaged file, or one made
 * to keep the app busy, may hold nothing but parts of a few bytes. Throws where there are more than a film has.
 */
export function heads(file: FileHandle, length: number): (at: number) => Promise<Buffer> {
  let [page, from, count] = [Buffer.alloc(0) as Buffer, 0, 0]
  return async (at) => {
    if (++count > PARTS) throw new Error('more parts than a film has')
    if (at + length > from + page.length) [page, from] = [await read(file, at, PAGE), at]
    return page.subarray(at - from, at - from + length)
  }
}

/**
 * Whether `bytes`, a file's content credentials or a picture, say that a model made it or part of it: by a digital source
 * type of IPTC's (cv.iptc.org/newscodes/digitalsourcetype), which stands in the manifest as plain text (C2PA Technical
 * Specification 2.2, §18.14). To be signed says nothing of it: a camera signs too, as `digitalCapture`, say.
 */
export const saysGenerated = (bytes: Buffer): boolean =>
  bytes.includes('digitalsourcetype/trainedAlgorithmicMedia') || bytes.includes('digitalsourcetype/compositeWithTrainedAlgorithmicMedia')

export function u32(n: number): Buffer {
  const bytes = Buffer.alloc(4)
  bytes.writeUInt32BE(n)
  return bytes
}

/** How much of a chunk tells it from the bytes around it. */
const TELLING = 4096
export const startOf = (from: number, to: number): Span => [from, Math.min(from + TELLING, to)]
export const endOf = (from: number, to: number): Span => [Math.max(from, to - TELLING), to]
