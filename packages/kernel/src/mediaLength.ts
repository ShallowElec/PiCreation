/**
 * How long a video or sound file lasts, as its own headers have it. An engine tells what it was asked for or what it
 * meant to make, and only the FFmpeg component, which not everybody has, could measure the file.
 */
import { open, type FileHandle } from 'node:fs/promises'

/** What the headers of all but an MP4 fit in, and the most that is read of the table an MP4 may keep at its end. */
const HEAD = 64 * 1024
const MOST = 32 * 1024 * 1024

async function read(file: FileHandle, at: number, length: number): Promise<Buffer> {
  const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, at)
  return buffer.subarray(0, bytesRead)
}

/** The seconds that the MP4, WebM, WAV or MP3 at `path` lasts; undefined when it does not say, as one cut short. */
export async function mediaSeconds(path: string): Promise<number | undefined> {
  const file = await open(path)
  try {
    const { size } = await file.stat()
    const head = await read(file, 0, HEAD)
    const seconds = await (head.toString('latin1', 4, 8) === 'ftyp'
      ? mp4Seconds(file, size)
      : head.toString('latin1', 0, 4) === 'RIFF'
        ? wavSeconds(head, size)
        : head.length > 4 && head.readUInt32BE(0) === EBML
          ? webmSeconds(head)
          : mp3Seconds(file, head, size))
    return seconds !== undefined && seconds > 0 && Number.isFinite(seconds) ? seconds : undefined
  } catch (error) {
    // Its headers name bytes that it does not have.
    if (error instanceof RangeError) return undefined
    throw error
  } finally {
    await file.close()
  }
}

/** The box of an MP4 at `at` in `data`, of which `room` bytes follow: its type, its size and that of its own header. */
function boxAt(data: Buffer, at: number, room: number): { type: string; size: number; header: number } | undefined {
  if (room < 8) return undefined
  const short = data.readUInt32BE(at)
  const header = short === 1 ? 16 : 8
  const size = short === 1 ? Number(data.readBigUInt64BE(at + 8)) : short || room
  return size < header ? undefined : { type: data.toString('latin1', at + 4, at + 8), size, header }
}

/** What the boxes of type `type` right inside `data` hold. */
function boxes(data: Buffer, type: string): Buffer[] {
  const found: Buffer[] = []
  for (let at = 0, box = boxAt(data, at, data.length); box; box = boxAt(data, at, data.length - at)) {
    if (box.type === type) found.push(data.subarray(at + box.header, at + box.size))
    at += box.size
  }
  return found
}

/** As long as the longest of its video tracks, or of its sound where it has no picture. */
async function mp4Seconds(file: FileHandle, size: number): Promise<number | undefined> {
  let movie: Buffer | undefined
  for (let at = 0; !movie;) {
    const box = boxAt(await read(file, at, 16), 0, size - at)
    if (!box) return undefined
    if (box.type === 'moov') movie = await read(file, at + box.header, Math.min(box.size - box.header, MOST))
    at += box.size
  }
  const [about] = boxes(movie, 'mvhd')
  if (!about) return undefined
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

/** What the elements of a WebM right inside `data` hold, by their ids, the first of each. */
function elements(data: Buffer): Map<number, Buffer> {
  const found = new Map<number, Buffer>()
  for (let at = 0; at < data.length;) {
    // The zero bits a number begins with say how many bytes it goes on for.
    const idLength = Math.clz32(data[at] ?? 0) - 23
    const sizeAt = at + idLength
    const sizeLength = Math.clz32(data[sizeAt] ?? 0) - 23
    if (idLength > 4 || sizeLength > 8 || sizeAt + sizeLength > data.length) break
    let size = data.readUInt8(sizeAt) & (0xff >> sizeLength)
    for (let i = 1; i < sizeLength; i++) size = size * 256 + data.readUInt8(sizeAt + i)
    const id = data.readUIntBE(at, idLength)
    at = sizeAt + sizeLength
    // A segment written as it streams has a size of all ones, past the end here as that of a long file is.
    if (!found.has(id)) found.set(id, data.subarray(at, at + size))
    at += size
  }
  return found
}

function webmSeconds(head: Buffer): number | undefined {
  const segment = elements(head).get(SEGMENT)
  const about = segment && elements(segment).get(INFO)
  const says = about && elements(about)
  const [duration, scale] = [says?.get(DURATION), says?.get(SCALE)]
  if (!duration) return undefined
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

/** Kilobits and samples a second of an MP3 by their place in its frame header, at full rate and at half or less. */
const MP3 = {
  full: { rates: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320], samples: 1152, tag: { mono: 17, stereo: 32 } },
  low: { rates: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160], samples: 576, tag: { mono: 9, stereo: 17 } },
  hertz: [44_100, 48_000, 32_000],
}

/** By the frames its first one counts, or else by its size, all frames being as large as the first. */
async function mp3Seconds(file: FileHandle, head: Buffer, size: number): Promise<number | undefined> {
  // A tag before the sound, with maybe a cover in it, has its length in four times seven bits.
  const tag = head.toString('latin1', 0, 3) === 'ID3' ? 10 + [6, 7, 8, 9].reduce((n, i) => n * 128 + head.readUInt8(i), 0) : 0
  const frame = await read(file, tag, 64)
  const [sync, rates, mode] = [frame.readUInt16BE(0), frame.readUInt8(2), frame.readUInt8(3)]
  // Eleven bits to find it by, the version, and the layer, which is the third.
  if (sync >> 5 !== 0x7ff || ((sync >> 1) & 3) !== 1) return undefined
  const version = (sync >> 3) & 3
  const { rates: kilobits, samples, tag: skip } = version === 3 ? MP3.full : MP3.low
  const hertz = (MP3.hertz[(rates >> 2) & 3] ?? 0) / (version === 3 ? 1 : version === 2 ? 2 : 4)
  const counted = 4 + (mode >> 6 === 3 ? skip.mono : skip.stereo)
  if (['Xing', 'Info'].includes(frame.toString('latin1', counted, counted + 4)) && frame.readUInt32BE(counted + 4) & 1)
    return (frame.readUInt32BE(counted + 8) * samples) / hertz
  return ((size - tag) * 8) / ((kilobits[rates >> 4] ?? 0) * 1000)
}
