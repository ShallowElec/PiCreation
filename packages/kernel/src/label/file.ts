/**
 * The AI label of a file on disk: which one it carries, and a copy of it with one; and how long the file lasts. No
 * picture, video or sound is decoded or encoded again: the label goes in between the file's own bytes, by the format's
 * reader beside this one. FFmpeg is not needed, so a file is labelled and timed as it is stored, whether or not it is
 * installed.
 */
import { createReadStream, createWriteStream } from 'node:fs'
import { open, rm, type FileHandle } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import { read, type Carrier, type Piece } from './bytes'
import { mp3 } from './mp3'
import { mp4 } from './mp4'
import { picture } from './picture'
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
  return kind(file, size).catch((error: unknown) => {
    // A structure not understood tells nothing, which stops no one who asks; whoever labels the file hears why it cannot be.
    const refuse = () => {
      throw error
    }
    return { media: refuse, write: refuse }
  })
}

/** What `work` makes of the file at `path` and of what that tells. */
async function reading<T>(path: string, work: (carrier: Carrier, file: FileHandle) => T | Promise<T>): Promise<T> {
  const file = await open(path)
  try {
    return await work(await carrierOf(file), file)
  } finally {
    await file.close()
  }
}

/** What the file at `path` says of how it was made. */
export const fileSays = (path: string): Promise<Pick<Carrier, 'label' | 'credentials' | 'generated'>> =>
  reading(path, ({ label, credentials, generated }) => ({
    ...(label === undefined ? {} : { label }),
    ...(credentials ? { credentials } : {}),
    ...(generated ? { generated } : {}),
  }))

/** A container may identify the tracks even when it gives no usable duration. */
export const fileTiming = (path: string) =>
  reading(path, async (carrier) => {
    let duration: number | undefined
    try {
      const seconds = await carrier.seconds?.()
      if (seconds !== undefined && seconds > 0 && Number.isFinite(seconds)) duration = seconds
    } catch (error) {
      // Tables not understood tell nothing, as in `carrierOf`; a disk that does not answer is no fault of theirs.
      if (error instanceof Error && 'syscall' in error) throw error
    }
    return { duration, trackKind: carrier.trackKind }
  })

async function* joined(path: string, pieces: Piece[]): AsyncGenerator<Uint8Array> {
  for (const piece of pieces) {
    if (piece instanceof Uint8Array) yield piece
    else if (piece[0] < piece[1]) yield* createReadStream(path, { start: piece[0], end: piece[1] - 1 })
  }
}

/** The bytes where `file` says its media is. */
const mediaIn = async (file: FileHandle, { media }: Carrier) =>
  Buffer.concat(await Promise.all(media().map(([from, to]) => read(file, from, to - from))))

/**
 * Writes a copy of the file at `from` to `to` with `label` in it and everything else as it is. Throws why, and leaves no
 * copy, when the file is not understood to its last byte or cannot take a label. A place off by one would ruin a video
 * that somebody paid for, so the copy only counts once it is read afresh: it says the label, and what its own tables lead
 * to is what the file's led to.
 */
export async function labelFile(from: string, to: string, label: string): Promise<void> {
  try {
    await reading(from, async (made, file) => {
      const media = await mediaIn(file, made)
      await pipeline(joined(from, await made.write(label)), createWriteStream(to))
      await reading(to, async (copy, written) => {
        if (!media.equals(await mediaIn(written, copy))) throw new Error('its media would be lost')
        if (copy.label !== label) throw new Error('the label does not read back')
      })
    })
  } catch (error) {
    await rm(to, { force: true })
    throw error
  }
}
