/**
 * The AI label of an MP4 (TC260-PG-20257A): the key `AIGC` in a `meta` box in `moov.udta`, where FFmpeg puts it too. It is
 * written into the bytes, as FFmpeg's own copy of an MP4 loses its cover, the end trim of Opus sound and more. The box
 * makes `moov` longer, so the media after it moves, and the tables of where its samples are follow. The layout is that of
 * ISO/IEC 14496-12 and, for `keys` and `ilst`, of Apple's QuickTime File Format.
 */
import type { FileHandle } from 'node:fs/promises'
import { labelAt } from '../shared/aiLabel'
import { read, u32, type Carrier } from './bytes'

interface Box {
  type: string
  at: number
  /** Where what it holds starts, and where it ends. */
  data: number
  end: number
}

/** The boxes one after another in `b` from `at` to `end`. */
function boxes(b: Buffer, at: number, end: number): Box[] {
  const found: Box[] = []
  while (at + 8 <= end) {
    const size = b.readUInt32BE(at)
    if (size < 8 || at + size > end) throw new Error('a damaged MP4')
    found.push({ type: b.toString('latin1', at + 4, at + 8), at, data: at + 8, end: at + size })
    at += size
  }
  return found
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

const KEY = Buffer.concat([u32(12), Buffer.from('mdtaAIGC')])
/** The label as the item of the key numbered `index`. */
const item = (index: number, label: string) =>
  Buffer.concat([u32(24 + Buffer.byteLength(label)), u32(index), box('data', u32(1), u32(0), Buffer.from(label))])

/** The box of a file's own type that holds its content credentials. */
const C2PA = Buffer.from('d8fec3d61b0e483c92975828877ec481', 'hex')
/** Boxes beside `moov` that hold places in the file: a fragment of the media, and pictures kept as items. */
const POINTING = new Set(['moof', 'meta'])
const TABLES = new Set(['trak', 'mdia', 'minf', 'stbl'])

/** Moves by `by` every place from `from` on that the tables of `b`'s boxes between `at` and `end` name. */
function shift(b: Buffer, at: number, end: number, from: number, by: number): void {
  for (const x of boxes(b, at, end)) {
    if (TABLES.has(x.type)) shift(b, x.data, x.end, from, by)
    if (x.type === 'saio' || x.type === 'cmov') throw new Error(`an MP4 with a ${x.type} box`)
    if (x.type === 'stco')
      for (let i = x.data + 8; i < x.end; i += 4) if (b.readUInt32BE(i) >= from) b.writeUInt32BE(b.readUInt32BE(i) + by, i)
    if (x.type === 'co64')
      for (let i = x.data + 8; i < x.end; i += 8) {
        const place = b.readBigUInt64BE(i)
        if (place >= from) b.writeBigUInt64BE(place + BigInt(by), i)
      }
  }
}

export async function mp4(file: FileHandle, size: number): Promise<Carrier> {
  let place: Pick<Box, 'at' | 'end'> | undefined
  let pointing: string | undefined
  let credentials = false
  for (let at = 0; at < size;) {
    const head = await read(file, at, 24)
    if (head.length < 8) throw new Error('a damaged MP4')
    const type = head.toString('latin1', 4, 8)
    const short = head.readUInt32BE(0)
    // 1 stands for a size in the eight bytes after the type, 0 for a box up to the end of the file.
    const length = short === 1 ? Number(head.readBigUInt64BE(8)) : short || size - at
    if (length < 8 || at + length > size) throw new Error('a damaged MP4')
    if (type === 'moov' && short !== 1) place = { at, end: at + length }
    if (POINTING.has(type)) pointing ??= type
    if (type === 'uuid' && head.subarray(8).equals(C2PA)) credentials = true
    at += length
  }
  if (!place) throw new Error('an MP4 without a moov box')
  const { at: start, end } = place
  const moov = await read(file, start, end - start)
  const top = boxes(moov, 8, moov.length)
  const udta = top.find((x) => x.type === 'udta')
  const metas = [...(udta ? boxes(moov, udta.data, udta.end) : []), ...top]
    .filter((x) => x.type === 'meta')
    .map((meta) => {
      // Four bytes of version and flags come first, but not as QuickTime writes it.
      const plain = moov.toString('latin1', meta.data + 4, meta.data + 8) === 'hdlr'
      const inside = boxes(moov, meta.data + (plain ? 0 : 4), meta.end)
      return { ...meta, keys: inside.find((x) => x.type === 'keys'), ilst: inside.find((x) => x.type === 'ilst') }
    })
  const labels = metas.flatMap(({ keys, ilst }) => {
    // Some platforms write the item without a key.
    const names = keys && boxes(moov, keys.data + 8, keys.end).map((key) => moov.toString('utf8', key.data, key.end))
    return (ilst ? boxes(moov, ilst.data, ilst.end) : [])
      .filter((x) => !names || names[moov.readUInt32BE(x.at + 4) - 1] === 'AIGC')
      .flatMap((x) => labelAt(moov.toString('utf8', x.data + 16, x.end)) ?? [])
  })
  return {
    ...(labels[0] === undefined ? {} : { label: labels[0] }),
    credentials,
    write(label) {
      if (pointing) throw new Error(`an MP4 with a ${pointing} box`)
      let b: Buffer = Buffer.from(moov)
      const meta = metas.find((m) => udta && m.at > udta.at && m.end <= udta.end && m.keys && m.ilst)
      if (udta && meta?.keys && meta.ilst) {
        const count = b.readUInt32BE(meta.keys.data + 4) + 1
        b.writeUInt32BE(count, meta.keys.data + 4)
        const added = [
          { at: meta.keys.end, bytes: KEY, within: [0, udta.at, meta.at, meta.keys.at] },
          { at: meta.ilst.end, bytes: item(count, label), within: [0, udta.at, meta.at, meta.ilst.at] },
        ]
        // The later one first, so that the place of the other still holds.
        for (const { at, bytes, within } of added.sort((x, y) => y.at - x.at)) b = insert(b, at, bytes, within)
      } else {
        const hdlr = box('hdlr', u32(0), u32(0), Buffer.from('mdta'), Buffer.alloc(13))
        const own = box('meta', u32(0), hdlr, box('keys', u32(0), u32(1), KEY), box('ilst', item(1, label)))
        // Before a player's own tags, as some readers take the first of two.
        b = udta ? insert(b, udta.data, own, [0, udta.at]) : insert(b, b.length, box('udta', own), [0])
      }
      shift(b, 8, b.length, end, b.length - moov.length)
      return [[0, start], b, [end, size]]
    },
  }
}
