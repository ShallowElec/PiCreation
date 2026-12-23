/**
 * The AI label of an MP3 (TC260-PG-202510A): the frame `TXXX` described as `AIGC` in the ID3v2 tag before the sound, which
 * changes no frame of it. The layout is that of ID3v2.3.0 and ID3v2.4.0 (id3.org).
 */
import type { FileHandle } from 'node:fs/promises'
import { labelAt } from '../shared/aiLabel'
import { endOf, read, saysGenerated, startOf, u32, type Carrier } from './bytes'

/** A size of an ID3v2 tag, whose bytes hold seven bits each so that none looks like the start of sound. */
const syncsafe = (n: number) => Buffer.of((n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f)
const readSyncsafe = (b: Buffer, at: number) => b.subarray(at, at + 4).reduce((n, byte) => n * 128 + byte, 0)

/**
 * The text of the frame `data`, in the encoding its first byte names. UTF-16 says its byte order before each part of the
 * text; what is called Latin-1 is read as UTF-8, which some write there.
 */
function textOf(data: Buffer): string {
  const wide = data[0] === 1 || data[0] === 2
  const big = data[0] === 2 || data[1] === 0xfe
  return new TextDecoder(wide ? (big ? 'utf-16be' : 'utf-16le') : 'utf-8').decode(data.subarray(1)).replaceAll('\uFEFF', '')
}

export async function mp3(file: FileHandle, size: number): Promise<Carrier> {
  const head = await read(file, 0, 10)
  const tagged = head.toString('latin1', 0, 3) === 'ID3'
  const version = tagged ? head[3] : 4
  // An older version has other frames, and a flag says the tag is written another way.
  const known = !tagged || ((version === 3 || version === 4) && head[5] === 0)
  const length = tagged ? readSyncsafe(head, 6) : 0
  const frames = known ? await read(file, 10, length) : Buffer.alloc(0)
  let label: string | undefined
  let credentials = false
  let generated = false
  // The frames end where the padding starts.
  let end = 0
  while (end + 10 <= frames.length && frames[end] !== 0) {
    const type = frames.toString('latin1', end, end + 4)
    const next = end + 10 + (version === 4 ? readSyncsafe(frames, end + 4) : frames.readUInt32BE(end + 4))
    const data = frames.subarray(end + 10, next)
    if (type === 'TXXX') {
      const text = textOf(data)
      if (text.startsWith('AIGC\0')) label ??= labelAt(text.slice(5))
    }
    // Its media type comes first, in Latin-1 whatever the first byte says of the names after it.
    if (type === 'GEOB' && /^application\/[^\0]*c2pa/.test(data.toString('latin1', 1, 64))) {
      credentials = true
      generated ||= saysGenerated(data)
    }
    end = next
  }
  const sound = tagged ? 10 + length : 0
  return {
    ...(label === undefined ? {} : { label }),
    credentials,
    generated,
    // Nothing in an MP3 says how long it is, so one cut off in its sound passes for a whole one.
    media() {
      if (sound > size) throw new Error('an MP3 cut off in its tag')
      return [startOf(sound, size), endOf(sound, size)]
    },
    write(value) {
      if (!known || end > frames.length) throw new Error('an MP3 with a tag of another kind')
      const text = Buffer.from(`\0AIGC\0${value}`)
      const frame = Buffer.concat([Buffer.from('TXXX'), version === 4 ? syncsafe(text.length) : u32(text.length), Buffer.alloc(2), text])
      const start = tagged ? head.subarray(0, 6) : Buffer.from('ID3\x04\0\0', 'latin1')
      return [Buffer.concat([start, syncsafe(length + frame.length), frames.subarray(0, end), frame, frames.subarray(end)]), [sound, size]]
    },
  }
}
