/**
 * The AI label of a WebM (TC260-PG-20257A): the tag `AIGC`, in a `Tags` element at the end of the file, so nothing in it
 * moves. Its index names the element, in the spare room muxers leave after it, or a player would never look there. The
 * layout is that of Matroska (RFC 9559) in EBML (RFC 8794).
 */
import type { FileHandle } from 'node:fs/promises'
import { labelAt } from '../shared/aiLabel'
import { heads, PARTS, read, startOf, type Carrier } from './bytes'

const ID = {
  segment: 0x18538067,
  seekHead: 0x114d9b74,
  seek: 0x4dbb,
  seekId: 0x53ab,
  seekPosition: 0x53ac,
  cluster: 0x1f43b675,
  void: 0xec,
  crc: 0xbf,
  info: 0x1549a966,
  scale: 0x2ad7b1,
  duration: 0x4489,
  tags: 0x1254c367,
  tag: 0x7373,
  targets: 0x63c0,
  simpleTag: 0x67c8,
  tagName: 0x45a3,
  tagString: 0x4487,
}

/** `n` in `width` bytes, or in as few as hold it. */
function uint(n: number, width = Math.max(1, Math.ceil(Math.log2(n + 1) / 8))): Buffer {
  const bytes = Buffer.alloc(width)
  for (let i = width - 1; i >= 0; i--, n = Math.floor(n / 256)) bytes[i] = n % 256
  return bytes
}

/** The number that `bytes` hold. */
const numberIn = (bytes: Uint8Array) => bytes.reduce((n, byte) => n * 256 + byte, 0)

/** An element's size, in the eight bytes that hold any. */
const sized = (size: number) => Buffer.concat([Buffer.from([1]), uint(size, 7)])
/** The size of an element that goes on for as long as the file does. */
const UNKNOWN = Buffer.from('01ffffffffffffff', 'hex')

/** An element with its size in one byte where that holds it, as the index has little room to spare. */
function element(id: number, ...parts: Uint8Array[]): Buffer {
  const data = Buffer.concat(parts)
  return Buffer.concat([uint(id), data.length < 127 ? Buffer.of(0x80 | data.length) : sized(data.length), data])
}

interface Element {
  id: number
  at: number
  /** Where its size stands, where what it holds starts, and where it ends; an unknown size never does. */
  size: number
  data: number
  end: number
}

/** The element at `at` in `b`, whose first byte stands at `from` in the file. */
function elementAt(b: Buffer, at: number, from: number): Element {
  // How many bytes a number takes shows in the zeros its first one starts with.
  const width = (i: number, most: number) => {
    const bytes = Math.clz32(b[i] ?? 0) - 23
    if (bytes > most || i + bytes > b.length) throw new Error('a damaged WebM')
    return bytes
  }
  const id = width(at, 4)
  const size = width(at + id, 8)
  const digits = b.subarray(at + id, at + id + size)
  let length = 0
  digits.forEach((byte, i) => (length = length * 256 + (i ? byte : byte & (0xff >> size))))
  const unknown = digits.every((byte, i) => byte === (i ? 0xff : 0xff >> (size - 1)))
  const data = from + at + id + size
  return { id: b.readUIntBE(at, id), at: from + at, size: from + at + id, data, end: unknown ? Infinity : data + length }
}

/** The elements one after another in `b`, each with its bytes and with those of what it holds. */
function elements(b: Buffer): { id: number; whole: Buffer; held: Buffer }[] {
  const found = []
  for (let at = 0; at < b.length;) {
    const { id, data, end } = elementAt(b, at, 0)
    if (end > b.length || found.length === PARTS) throw new Error('a damaged WebM')
    found.push({ id, whole: b.subarray(at, end), held: b.subarray(data, end) })
    at = end
  }
  return found
}

/** The elements of the kind `id` in `b`. */
const of = (b: Buffer, id: number) => elements(b).filter((x) => x.id === id)

/** The label among the tags in `b`, what a `Tags` element holds. */
function labelIn(b: Buffer): string | undefined {
  for (const { held } of of(b, ID.tag).flatMap((tag) => of(tag.held, ID.simpleTag))) {
    if (of(held, ID.tagName)[0]?.held.toString() === 'AIGC') return labelAt(of(held, ID.tagString)[0]?.held.toString() ?? '')
  }
  return undefined
}

export async function webm(file: FileHandle, size: number): Promise<Carrier> {
  const headAt = heads(file, 12)
  const next = async (at: number) => elementAt(await headAt(at), 0, at)
  let segment = await next(0)
  while (segment.id !== ID.segment) segment = await next(segment.end)
  let label: string | undefined
  const parts: Element[] = []
  let at = segment.data
  while (at < Math.min(segment.end, size)) {
    const here = await next(at)
    if (here.id === ID.tags) label ??= labelIn(await read(file, here.data, here.end - here.data))
    parts.push(here)
    at = here.end
  }
  const index = parts.find((x) => x.id === ID.seekHead)
  const after = index && parts[parts.indexOf(index) + 1]
  const seeks = index ? await read(file, index.data, index.end - index.data) : Buffer.alloc(0)
  return {
    ...(label === undefined ? {} : { label }),
    async seconds() {
      const about = parts.find((x) => x.id === ID.info)
      // One written as it streams, whose size was not known then: nothing tells it from one cut short.
      if (!about || segment.end > size) return undefined
      const info = await read(file, about.data, about.end - about.data)
      const [duration, scale] = [of(info, ID.duration)[0]?.held, of(info, ID.scale)[0]?.held]
      if (!duration) return undefined
      const units = duration.length === 4 ? duration.readFloatBE(0) : duration.readDoubleBE(0)
      return (units * (scale ? numberIn(scale) : 1_000_000)) / 1e9
    },
    media() {
      // A part whose length is not known, as a recorder leaves its clusters, ends past the file too.
      if (at !== size || (segment.end !== size && segment.end !== Infinity)) throw new Error('a WebM that does not end where its parts do')
      // Every place in the file counts from where the segment's data starts, so all of them hold when these do.
      const places = new Map(parts.map((x) => [x.at - segment.data, x.id]))
      const part = (seek: Buffer, id: number) => numberIn(of(seek, id)[0]?.held ?? Buffer.alloc(0))
      for (const { held } of of(seeks, ID.seek))
        if (places.get(part(held, ID.seekPosition)) !== part(held, ID.seekId)) throw new Error('a WebM whose index leads elsewhere')
      // The first and the last cluster: each holds chunks of every track.
      return parts
        .filter((x) => x.id === ID.cluster)
        .filter((_, i, all) => i === 0 || i === all.length - 1)
        .map((x) => startOf(x.data, x.end))
    },
    write(value) {
      const named = element(ID.simpleTag, element(ID.tagName, Buffer.from('AIGC')), element(ID.tagString, Buffer.from(value)))
      const tags = element(ID.tags, element(ID.tag, element(ID.targets), named))
      const seek = element(ID.seek, element(ID.seekId, uint(ID.tags)), element(ID.seekPosition, uint(size - segment.data)))
      // Its checksum would no longer hold, and is not asked for.
      const kept = elements(seeks).filter((x) => x.id !== ID.crc)
      const longer = element(ID.seekHead, ...kept.map((x) => x.whole), seek)
      // What is left of the room is marked as such, which takes nine bytes.
      const room = index && after?.id === ID.void ? after.end - index.at - longer.length - 9 : -1
      if (!index || !after || room < 0) throw new Error('a WebM whose index has no room left')
      return [
        // Places in the file are counted from where the segment's data starts, so its size may take more room than it did.
        [0, segment.size],
        segment.end === size ? sized(size - segment.data + tags.length) : UNKNOWN,
        [segment.data, index.at],
        longer,
        Buffer.concat([uint(ID.void), sized(room), Buffer.alloc(room)]),
        [after.end, size],
        tags,
      ]
    },
  }
}
