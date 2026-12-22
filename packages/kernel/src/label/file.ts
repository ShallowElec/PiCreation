/**
 * The AI label of a file on disk: which one it carries, and a copy of it with one. No picture, video or sound is decoded
 * or encoded again: the label goes in between the file's own bytes, by the format's reader here or, for a picture, in
 * `shared/aiLabel.ts`. FFmpeg is not needed, so a file is labelled as it is stored, whether or not it is installed.
 */
import { createReadStream, createWriteStream } from 'node:fs'
import { open, rm, type FileHandle } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import { labelledPicture, pictureLabel } from '../shared/aiLabel'
import { read, type Carrier, type Piece } from './bytes'
import { mp3 } from './mp3'
import { mp4 } from './mp4'
import { wav } from './wav'
import { webm } from './webm'

async function carrierOf(file: FileHandle): Promise<Carrier> {
  const { size } = await file.stat()
  const head = await read(file, 0, 12)
  const at = (offset: number, type: string) => head.toString('latin1', offset, offset + type.length) === type
  const kind = at(4, 'ftyp')
    ? mp4
    : at(0, '\x1aE\xdf\xa3')
      ? webm
      : at(8, 'WAVE')
        ? wav
        : at(0, 'ID3') || (head[0] === 0xff && head[1] !== 0xd8)
          ? mp3
          : picture
  // A structure not understood tells nothing, which stops no one who asks; whoever labels the file hears why it cannot be.
  return kind(file, size).catch((error: unknown) => ({
    write: () => {
      throw error
    },
  }))
}

async function picture(file: FileHandle, size: number): Promise<Carrier> {
  const bytes = await read(file, 0, size)
  const label = await pictureLabel(bytes)
  return { ...(label === undefined ? {} : { label }), write: async (value) => [await labelledPicture(bytes, value)] }
}

/** What the file at `path` says of how it was made. */
export async function fileSays(path: string): Promise<Pick<Carrier, 'label' | 'credentials'>> {
  const file = await open(path)
  try {
    const { label, credentials } = await carrierOf(file)
    return { ...(label === undefined ? {} : { label }), ...(credentials ? { credentials } : {}) }
  } finally {
    await file.close()
  }
}

async function* joined(path: string, pieces: Piece[]): AsyncGenerator<Uint8Array> {
  for (const piece of pieces) {
    if (piece instanceof Uint8Array) yield piece
    else if (piece[0] < piece[1]) yield* createReadStream(path, { start: piece[0], end: piece[1] - 1 })
  }
}

/**
 * Writes a copy of the file at `from` to `to` with `label` in it and everything else as it is. Throws why, and leaves no
 * copy, when the file cannot take a label or the copy does not give it back.
 */
export async function labelFile(from: string, to: string, label: string): Promise<void> {
  const file = await open(from)
  try {
    const { write } = await carrierOf(file)
    await pipeline(joined(from, await write(label)), createWriteStream(to))
    if ((await fileSays(to)).label !== label) throw new Error('the label does not read back')
  } catch (error) {
    await rm(to, { force: true })
    throw error
  } finally {
    await file.close()
  }
}
