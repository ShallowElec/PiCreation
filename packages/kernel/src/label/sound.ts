/**
 * The AI label of a sound (TC260-PG-202510A): in a WAV a chunk `AIGC` of its own, in an MP3 the ID3v2 frame `TXXX`
 * described as `AIGC`. Neither changes a sample or a frame of the sound.
 */
import type { FileHandle } from 'node:fs/promises'
import { labelAt } from '../shared/aiLabel'
import { read, u32, type Carrier } from './bytes'

export async function wav(file: FileHandle, size: number): Promise<Carrier> {
  let label: string | undefined
  let credentials = false
  let sound: number | undefined
  for (let at = 12; at + 8 <= size;) {
    const head = await read(file, at, 8)
    const type = head.toString('latin1', 0, 4)
    const length = head.readUInt32LE(4)
    if (type === 'AIGC') label ??= labelAt((await read(file, at + 8, length)).toString())
    if (type === 'C2PA') credentials = true
    if (type === 'data') sound ??= at
    at += 8 + length + (length % 2)
  }
  const riff = await read(file, 0, 12)
  return {
    ...(label === undefined ? {} : { label }),
    credentials,
    write(value) {
      if (sound === undefined) throw new Error('a WAV without sound')
      const text = Buffer.from(value)
      const chunk = Buffer.concat([Buffer.from('AIGC'), Buffer.alloc(4), text, Buffer.alloc(text.length % 2)])
      chunk.writeUInt32LE(text.length, 4)
      const head = Buffer.from(riff)
      const length = head.readUInt32LE(4)
      // A sound written as it was made stands as the longest there is, its length not known as it started.
      if (length !== 0xffffffff) head.writeUInt32LE(length + chunk.length, 4)
      return [head, [12, sound], chunk, [sound, size]]
    },
  }
}

/** A size of an ID3v2 tag, whose bytes hold seven bits each so that none looks like the start of sound. */
const syncsafe = (n: number) => Buffer.of((n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f)
const readSyncsafe = (b: Buffer, at: number) => b.subarray(at, at + 4).reduce((n, byte) => n * 128 + byte, 0)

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
  // The frames end where the padding starts.
  let end = 0
  while (end + 10 <= frames.length && frames[end] !== 0) {
    const type = frames.toString('latin1', end, end + 4)
    const next = end + 10 + (version === 4 ? readSyncsafe(frames, end + 4) : frames.readUInt32BE(end + 4))
    const text = frames.toString('utf8', end + 11, next)
    if (type === 'TXXX' && text.startsWith('AIGC\0')) label ??= labelAt(text.slice(5))
    if (type === 'GEOB' && text.startsWith('application/') && text.split('\0', 1)[0]?.includes('c2pa')) credentials = true
    end = next
  }
  return {
    ...(label === undefined ? {} : { label }),
    credentials,
    write(value) {
      if (!known || end > frames.length) throw new Error('an MP3 with a tag of another kind')
      const text = Buffer.from(`\0AIGC\0${value}`)
      const frame = Buffer.concat([Buffer.from('TXXX'), version === 4 ? syncsafe(text.length) : u32(text.length), Buffer.alloc(2), text])
      const start = tagged ? head.subarray(0, 6) : Buffer.from('ID3\x04\0\0', 'latin1')
      return [
        Buffer.concat([start, syncsafe(length + frame.length), frames.subarray(0, end), frame, frames.subarray(end)]),
        [tagged ? 10 + length : 0, size],
      ]
    },
  }
}
