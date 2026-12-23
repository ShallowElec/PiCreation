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

/** The most that is read of the sound, over half an hour at 128 kbit. */
const MOST = 32 * 1024 * 1024

/** What the numbers in the header of a frame stand for, at the full rate and at half or a quarter of it. */
const RATES = {
  full: { kilobits: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320], samples: 1152, mono: 17, stereo: 32 },
  low: { kilobits: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160], samples: 576, mono: 9, stereo: 17 },
  hertz: [44_100, 48_000, 32_000],
}

/** The frame of an MP3 at `at`, by its header; undefined when none is there or, at a rate of its own, it tells no size. */
function frameAt(data: Buffer, at: number): { size: number; samples: number; hertz: number; about: number } | undefined {
  const bits = data.readUInt32BE(at)
  const version = (bits >> 19) & 3
  // Eleven bits to find it by, and the layer, which is the third.
  if (bits >>> 21 !== 0x7ff || version === 1 || ((bits >> 17) & 3) !== 1) return undefined
  const { kilobits, samples, mono, stereo } = version === 3 ? RATES.full : RATES.low
  const rate = kilobits[(bits >> 12) & 15]
  const hertz = (RATES.hertz[(bits >> 10) & 3] ?? 0) / (version === 3 ? 1 : version === 2 ? 2 : 4)
  if (!rate || !hertz) return undefined
  const size = Math.floor((samples * rate * 125) / hertz) + ((bits >> 9) & 1)
  return { size, samples, hertz, about: at + 4 + (((bits >> 6) & 3) === 3 ? mono : stereo) }
}

/**
 * The samples that a frame telling of the others takes off them, by where it does: those its encoder put before and after
 * the sound; undefined for a frame of sound.
 */
function toldOff(data: Buffer, about: number): number | undefined {
  if (!['Xing', 'Info'].includes(data.toString('latin1', about, about + 4))) return undefined
  const has = data.readUInt32BE(about + 4)
  // Each of four things before the encoder's name may be left out.
  const encoder = about + 8 + [4, 4, 100, 4].reduce((sum, length, i) => sum + (has & (1 << i) ? length : 0), 0)
  if (!['LAME', 'Lavf', 'Lavc'].includes(data.toString('latin1', encoder, encoder + 4))) return 0
  const both = data.readUIntBE(encoder + 21, 3)
  return (both >> 12) + (both & 0xfff)
}

/**
 * By its frames, each of its own size, as nothing else says how many there are: a count in the first is missing from many
 * files, and is that of the first part where several were joined. One cut short lasts as long as what is there.
 */
function soundSeconds(data: Buffer): number | undefined {
  let [samples, hertz] = [0, 0]
  for (let at = 0; at + 4 <= data.length;) {
    const tag = data.toString('latin1', at, at + 3)
    // A tag before the sound, with maybe a cover in it, has its length in four times seven bits.
    if (tag === 'ID3') at += 10 + [6, 7, 8, 9].reduce((n, i) => n * 128 + data.readUInt8(at + i), 0)
    else if (tag === 'TAG') at += 128
    else {
      const frame = frameAt(data, at)
      if (!frame || (hertz && hertz !== frame.hertz)) return undefined
      hertz = frame.hertz
      if (at + frame.size > data.length) break
      // Fraunhofer's encoder tells of the others at a place of its own, and of nothing to take off.
      const off = data.toString('latin1', at + 36, at + 40) === 'VBRI' ? 0 : toldOff(data, frame.about)
      samples += off === undefined ? frame.samples : -off
      at += frame.size
    }
  }
  return samples / hertz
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
    seconds: async () => (size - sound > MOST ? undefined : soundSeconds(await read(file, sound, size - sound))),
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
