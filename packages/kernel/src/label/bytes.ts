/** What the readers of each kind of video and sound have in common; see file.ts. */
import type { FileHandle } from 'node:fs/promises'

/** Part of a file to be written: bytes of its own, or a range of the file it is made from. */
export type Piece = Uint8Array | [from: number, to: number]

/** What a file tells of itself, and how a label goes into it. */
export interface Carrier {
  /** The AI label it carries. */
  label?: string
  /** It carries content credentials (C2PA), which say how it was made and are signed over the file's bytes. */
  credentials?: boolean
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

export function u32(n: number): Buffer {
  const bytes = Buffer.alloc(4)
  bytes.writeUInt32BE(n)
  return bytes
}
