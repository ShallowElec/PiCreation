/**
 * The AI label of an MP4 (TC260-PG-20257A): the key `AIGC` in a `meta` box in `moov.udta`, where FFmpeg puts it too. It is
 * written into the bytes, as FFmpeg's own copy of an MP4 loses its cover, the end trim of Opus sound and more. The box
 * makes `moov` longer, so the media after it moves, and the tables of where its chunks are (§8.7.5) follow. The layout is
 * that of ISO/IEC 14496-12 and, for `keys` and `ilst`, of Apple's QuickTime File Format.
 */
import type { FileHandle } from 'node:fs/promises'
import { labelAt } from '../shared/aiLabel'
import { heads, PARTS, read, saysGenerated, startOf, u32, type Carrier } from './bytes'

interface Box {
  type: string
  at: number
  /** Where what it holds starts, and where it ends. */
  data: number
  end: number
}

/** The boxes one after another in `b` from `at` to `end`, which they fill. */
function boxes(b: Buffer, at: number, end: number): Box[] {
  const found: Box[] = []
  // QuickTime may end a list of user data with four zeros.
  while (at < end && !(at + 4 === end && b.readUInt32BE(at) === 0)) {
    const size = at + 8 > end ? 0 : b.readUInt32BE(at)
    if (size < 8 || at + size > end || found.length === PARTS) throw new Error('a damaged MP4')
    found.push({ type: b.toString('latin1', at + 4, at + 8), at, data: at + 8, end: at + size })
    at += size
  }
  return found
}

/** The boxes in the box `x`. */
function held(b: Buffer, x: Box): Box[] {
  // In a `meta` four bytes of version and flags come first, but not as QuickTime writes it.
  const plain = x.type !== 'meta' || b.toString('latin1', x.data + 4, x.data + 8) === 'hdlr'
  return boxes(b, x.data + (plain ? 0 : 4), x.end)
}

function box(type: string, ...parts: Uint8Array[]): Buffer {
  const data = Buffer.concat(parts)
  return Buffer.concat([u32(8 + data.length), Buffer.from(type, 'latin1'), data])
}

/** `b` with `added` at `at`, and the boxes that start at `within`, which it lies in, as much longer. */
function insert(b: Buffer, at: number, added: Buffer, within: number[]): Buffer {
  const grown = Buffer.concat([b.subarray(0, at), added, b.subarray(at)])
  for (const start of within) grown.writeUInt32BE(grown.readUInt32BE(start) + added.length, start)
  return grown
}

/** What comes before the label where a platform keeps it in another item, such as the comment. */
const NAMED = /^\s*\{\s*"AIGC"\s*:\s*(?=\{)/

const KEY = Buffer.concat([u32(12), Buffer.from('mdtaAIGC')])
/** The label as the item of the key numbered `index`. */
const item = (index: number, label: string) =>
  Buffer.concat([u32(24 + Buffer.byteLength(label)), u32(index), box('data', u32(1), u32(0), Buffer.from(label))])

/** The box of a file's own type that holds its content credentials. */
const C2PA = Buffer.from('d8fec3d61b0e483c92975828877ec481', 'hex')
/** The boxes beside `moov` that name no place in the file. Any other may, as `moof`, `sidx` and `meta` do. */
const PLAIN = new Set(['ftyp', 'mdat', 'free', 'skip', 'wide', 'uuid'])
/** The boxes in `moov` that name places in another way than the tables of chunks do, or that pack those tables. */
const OTHERWISE = new Set(['saio', 'iloc', 'cmov'])
/** The boxes that may hold either. */
const HOLDING = new Set(['trak', 'mdia', 'minf', 'stbl', 'udta', 'meta'])

/** A table of where the chunks of a track start in the file. */
interface Table {
  /** Where in the bytes of `moov` its first place stands, and where its last one ends. */
  from: number
  to: number
  /** How many bytes each takes. */
  width: 4 | 8
}

/** The tables among the boxes `found` in `b` and in what they hold, one for each track. */
function tables(b: Buffer, found: Box[]): Table[] {
  return found.flatMap((x) => {
    if (OTHERWISE.has(x.type)) throw new Error(`an MP4 with ${x.type} in its moov`)
    if (HOLDING.has(x.type)) return tables(b, held(b, x))
    if (x.type !== 'stco' && x.type !== 'co64') return []
    const width = x.type === 'co64' ? 8 : 4
    // Four bytes of version and flags, and how many there are.
    const from = x.data + 8
    if (from + b.readUInt32BE(x.data + 4) * width !== x.end) throw new Error('a damaged MP4')
    return [{ from, to: x.end, width }]
  })
}

const placeAt = (b: Buffer, at: number, width: 4 | 8) => (width === 8 ? Number(b.readBigUInt64BE(at)) : b.readUInt32BE(at))

export async function mp4(file: FileHandle, size: number): Promise<Carrier> {
  let movie: Pick<Box, 'at' | 'end'> | undefined
  let unknown: string | undefined
  let credentials = false
  let generated = false
  const mdats: Pick<Box, 'data' | 'end'>[] = []
  const headAt = heads(file, 24)
  for (let at = 0; at < size;) {
    const head = await headAt(at)
    if (head.length < 8) throw new Error('a damaged MP4')
    const type = head.toString('latin1', 4, 8)
    const short = head.readUInt32BE(0)
    // 1 stands for a size in the eight bytes after the type, 0 for a box up to the end of the file.
    const length = short === 1 ? Number(head.readBigUInt64BE(8)) : short || size - at
    const end = at + length
    if (length < 8 || end > size) throw new Error('a damaged MP4')
    // The tables of a second `moov` would not follow the media, so that one is not known either.
    if (type === 'moov' && short !== 1 && !movie) movie = { at, end }
    else if (!PLAIN.has(type)) unknown ??= type
    if (type === 'mdat') mdats.push({ data: at + (short === 1 ? 16 : 8), end })
    if (type === 'uuid' && head.subarray(8).equals(C2PA)) {
      credentials = true
      generated ||= saysGenerated(await read(file, at, length))
    }
    at = end
  }
  if (!movie) throw new Error('an MP4 without a moov box')
  const { at: start, end } = movie
  const moov = await read(file, start, end - start)
  const top = boxes(moov, 8, moov.length)
  const udta = top.find((x) => x.type === 'udta')
  const metas = [...(udta ? held(moov, udta) : []), ...top]
    .filter((x) => x.type === 'meta')
    .map((meta) => {
      const inside = held(moov, meta)
      return { ...meta, keys: inside.find((x) => x.type === 'keys'), ilst: inside.find((x) => x.type === 'ilst') }
    })
  const labels = metas.flatMap(({ keys, ilst }) => {
    // Some platforms write the item without a key.
    const names = keys && boxes(moov, keys.data + 8, keys.end).map((key) => moov.toString('utf8', key.data, key.end))
    return (ilst ? held(moov, ilst) : []).flatMap((x) => {
      const text = moov.toString('utf8', x.data + 16, x.end)
      const value = text.replace(NAMED, '')
      const own = !names || names[moov.readUInt32BE(x.at + 4) - 1] === 'AIGC'
      return (own || value !== text ? labelAt(value) : undefined) ?? []
    })
  })
  // A fragmented movie can name its tracks even when the tables cannot tell their duration.
  const bytes = (x: Box) => moov.subarray(x.data, x.end)
  const tracks = top.flatMap((track) => {
    if (track.type !== 'trak') return []
    const parts = held(moov, track)
    const media = parts.find((x) => x.type === 'mdia')
    const handler = media && held(moov, media).find((x) => x.type === 'hdlr')
    if (!handler) return []
    return [{ kind: bytes(handler).toString('latin1', 8, 12), header: parts.find((x) => x.type === 'tkhd') }]
  })
  const video = tracks.some((track) => track.kind === 'vide')
  const audio = tracks.some((track) => track.kind === 'soun')
  return {
    ...(labels[0] === undefined ? {} : { label: labels[0] }),
    credentials,
    generated,
    ...(video || audio ? { trackKind: video ? 'video' : 'audio' } : {}),
    seconds() {
      const about = top.find((x) => x.type === 'mvhd')
      // Written in fragments, only what came first is in its tables.
      if (!about || top.some((x) => x.type === 'mvex')) return undefined
      let picture = 0
      let sound = 0
      for (const { kind, header } of tracks) {
        if (!header) continue
        const b = bytes(header)
        // Version 1 of a header has 64-bit times; one of a file written as it streams has none, or all bits set.
        const units = b[0] ? Number(b.readBigUInt64BE(28)) : b.readUInt32BE(20)
        if (units >= 0xffffffff) continue
        if (kind === 'vide') picture = Math.max(picture, units)
        if (kind === 'soun') sound = Math.max(sound, units)
      }
      const b = bytes(about)
      return (picture || sound) / b.readUInt32BE(b[0] ? 20 : 12)
    },
    media() {
      if (unknown) throw new Error(`an MP4 with ${unknown} beside its moov`)
      return tables(moov, top)
        .filter(({ from, to }) => from < to)
        .flatMap(({ from, to, width }) => [placeAt(moov, from, width), placeAt(moov, to - width, width)])
        .map((place) => {
          const mdat = mdats.find((x) => x.data <= place && place < x.end)
          if (!mdat) throw new Error('an MP4 whose tables lead outside its media')
          return startOf(place, mdat.end)
        })
    },
    write(label) {
      let b: Buffer = Buffer.from(moov)
      const meta = metas.find((m) => udta && m.at > udta.at && m.end <= udta.end && m.keys && m.ilst)
      if (udta && meta?.keys && meta.ilst) {
        const count = b.readUInt32BE(meta.keys.data + 4) + 1
        b.writeUInt32BE(count, meta.keys.data + 4)
        const added = [
          { at: meta.keys.end, bytes: KEY, within: [udta.at, meta.at, meta.keys.at] },
          { at: meta.ilst.end, bytes: item(count, label), within: [udta.at, meta.at, meta.ilst.at] },
        ]
        // The later one first, so that the place of the other still holds.
        for (const { at, bytes, within } of added.sort((x, y) => y.at - x.at)) b = insert(b, at, bytes, within)
      } else {
        const hdlr = box('hdlr', u32(0), u32(0), Buffer.from('mdta'), Buffer.alloc(13))
        const own = box('meta', u32(0), hdlr, box('keys', u32(0), u32(1), KEY), box('ilst', item(1, label)))
        // Before a player's own tags, as some readers take the first of two.
        b = udta ? insert(b, udta.data, own, [udta.at]) : insert(b, b.length, box('udta', own), [])
      }
      b.writeUInt32BE(b.length)
      for (const { from, to, width } of tables(b, boxes(b, 8, b.length)))
        for (let at = from; at < to; at += width) {
          const place = placeAt(b, at, width)
          if (place < end) continue
          const moved = place + b.length - moov.length
          if (width === 8) b.writeBigUInt64BE(BigInt(moved), at)
          else b.writeUInt32BE(moved, at)
        }
      return [[0, start], b, [end, size]]
    },
  }
}
