/**
 * How long a video or sound file lasts, as its own headers have it. An engine tells what it was asked for or what it
 * meant to make, and only the FFmpeg component, which not everybody has, could measure the file. A file that was cut
 * short, or that is not all described by what is read here, says nothing rather than something wrong.
 */
import { open, type FileHandle } from 'node:fs/promises'

/** What the headers of all but an MP4 and an MP3 fit in. */
const HEAD = 64 * 1024
/** The most that is read of the table an MP4 may keep at its end, or of an MP3, over half an hour at 128 kbit. */
const MOST = 32 * 1024 * 1024
/** Far more boxes than an MP4 has side by side, so that a file of nothing else is not read for long. */
const PARTS = 1000

async function read(file: FileHandle, at: number, length: number): Promise<Buffer> {
  const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, at)
  return buffer.subarray(0, bytesRead)
}

/**
 * The seconds that the MP4, WebM, WAV or MP3 at `path` lasts; undefined when it does not say. What its engine `told`
 * counts where that is one frame more: a writer that is not told how long a frame shows ends the file as the last begins.
 */
export async function mediaSeconds(path: string, told: { duration?: number; fps?: number } = {}): Promise<number | undefined> {
  const seconds = await fileSeconds(path)
  if (seconds === undefined || !(seconds > 0 && Number.isFinite(seconds))) return undefined
  // Such a file may round its length to the millisecond.
  const more = (told.duration ?? 0) - seconds
  return told.duration && told.fps && more > 0 && more <= 1 / told.fps + 0.001 ? told.duration : seconds
}

async function fileSeconds(path: string): Promise<number | undefined> {
  const file = await open(path)
  try {
    const { size } = await file.stat()
    const head = await read(file, 0, HEAD)
    if (head.toString('latin1', 4, 8) === 'ftyp') return await mp4Seconds(file, size)
    if (head.toString('latin1', 0, 4) === 'RIFF') return wavSeconds(head, size)
    if (head.length > 4 && head.readUInt32BE(0) === EBML) return webmSeconds(head, size)
    return size > MOST ? undefined : mp3Seconds(await read(file, 0, size))
  } catch (error) {
    // Its headers name bytes that it does not have.
    if (error instanceof RangeError) return undefined
    throw error
  } finally {
    await file.close()
  }
}

/** The box of an MP4 that `data` has at `at`, `room` bytes before the end of what holds it: its type, and the bytes that it and its header take. */
function boxAt(data: Buffer, at: number, room: number): { type: string; size: number; header: number } {
  const short = data.readUInt32BE(at)
  const header = short === 1 ? 16 : 8
  const size = short === 1 ? Number(data.readBigUInt64BE(at + 8)) : short || room
  if (size < header || size > room) throw new RangeError('a box that ends past what holds it')
  return { type: data.toString('latin1', at + 4, at + 8), size, header }
}

/** What the boxes of type `type` right inside `data` hold. */
function boxes(data: Buffer, type: string): Buffer[] {
  const found: Buffer[] = []
  // QuickTime may end a list with four zeros.
  for (let at = 0, count = 0; at + 8 <= data.length; count++) {
    if (count === PARTS) throw new RangeError('more boxes than an MP4 has')
    const box = boxAt(data, at, data.length - at)
    if (box.type === type) found.push(data.subarray(at + box.header, at + box.size))
    at += box.size
  }
  return found
}

async function mp4Seconds(file: FileHandle, size: number): Promise<number | undefined> {
  let movie: Buffer | undefined
  for (let at = 0, count = 0; at < size; count++) {
    if (count === PARTS) return undefined
    const box = boxAt(await read(file, at, 16), 0, size - at)
    if (box.type === 'moov') movie ??= await read(file, at + box.header, Math.min(box.size - box.header, MOST))
    at += box.size
  }
  return movie && movieSeconds(movie)
}

/** The seconds that a `moov` box tells: as long as the longest of its video tracks, or of its sound where it has no picture. */
function movieSeconds(movie: Buffer): number | undefined {
  const [about] = boxes(movie, 'mvhd')
  // Written in fragments, only what came first is in its tables.
  if (!about || boxes(movie, 'mvex').length) return undefined
  const tracks = boxes(movie, 'trak').flatMap((track) => {
    const [header] = boxes(track, 'tkhd')
    const [handler] = boxes(track, 'mdia').flatMap((media) => boxes(media, 'hdlr'))
    if (!header || !handler) return []
    // Version 1 of a header has 64-bit times; one of a file written as it streams has none, or all bits set.
    const units = header[0] ? Number(header.readBigUInt64BE(28)) : header.readUInt32BE(20)
    return [{ kind: handler.toString('latin1', 8, 12), units: units < 0xffffffff ? units : 0 }]
  })
  const longest = (kind: string) => Math.max(0, ...tracks.flatMap((track) => (track.kind === kind ? [track.units] : [])))
  return (longest('vide') || longest('soun')) / about.readUInt32BE(about[0] ? 20 : 12)
}

const EBML = 0x1a45dfa3
const SEGMENT = 0x18538067
const INFO = 0x1549a966
const SCALE = 0x2ad7b1
const DURATION = 0x4489

/**
 * What the first element `id` holds, of those of a WebM one after another in `data`; none when it is not there. `room` is
 * how many bytes all of them take, of which `data` may have only the first.
 */
function element(data: Buffer, id: number, room = data.length): { held: Buffer; size: number } | undefined {
  for (let at = 0; at < data.length;) {
    // The zero bits a number begins with say how many bytes it goes on for.
    const idLength = Math.clz32(data[at] ?? 0) - 23
    const sizeAt = at + idLength
    const sizeLength = Math.clz32(data[sizeAt] ?? 0) - 23
    if (idLength > 4 || sizeLength > 8) return undefined
    let size = data.readUInt8(sizeAt) & (0xff >> sizeLength)
    for (let i = 1; i < sizeLength; i++) size = size * 256 + data.readUInt8(sizeAt + i)
    const from = sizeAt + sizeLength
    // So does one written as it streams, whose size, not known then, has all bits set: nothing tells it from one cut short.
    if (from + size > room) throw new RangeError('an element that ends past what holds it')
    if (data.readUIntBE(at, idLength) === id) return { held: data.subarray(from, from + size), size }
    at = from + size
  }
  return undefined
}

function webmSeconds(head: Buffer, size: number): number | undefined {
  const segment = element(head, SEGMENT, size)
  const about = segment && element(segment.held, INFO, segment.size)
  const duration = about && element(about.held, DURATION)?.held
  if (!duration) return undefined
  const scale = element(about.held, SCALE)?.held
  const units = duration.length === 4 ? duration.readFloatBE(0) : duration.readDoubleBE(0)
  return (units * (scale ? scale.readUIntBE(0, scale.length) : 1_000_000)) / 1e9
}

function wavSeconds(head: Buffer, size: number): number | undefined {
  let bytesPerSecond = 0
  for (let at = 12; at + 8 <= head.length;) {
    const [type, length] = [head.toString('latin1', at, at + 4), head.readUInt32LE(at + 4)]
    at += 8
    if (type === 'fmt ') bytesPerSecond = head.readUInt32LE(at + 8)
    // One written as it streams names more than it has.
    if (type === 'data') return Math.min(length, size - at) / bytesPerSecond
    at += length + (length % 2)
  }
  return undefined
}

/** What the numbers in the header of an MP3's frame stand for, at the full rate and at half or a quarter of it. */
const MP3 = {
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
  const { kilobits, samples, mono, stereo } = version === 3 ? MP3.full : MP3.low
  const rate = kilobits[(bits >> 12) & 15]
  const hertz = (MP3.hertz[(bits >> 10) & 3] ?? 0) / (version === 3 ? 1 : version === 2 ? 2 : 4)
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
function mp3Seconds(data: Buffer): number | undefined {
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
      const off = toldOff(data, frame.about)
      samples += off === undefined ? frame.samples : -off
      at += frame.size
    }
  }
  return samples / hertz
}
