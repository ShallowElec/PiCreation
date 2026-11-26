/**
 * A zip archive written as it goes, for exports streamed to a browser. A file's size and CRC are known before its
 * entry is written, so no data descriptors are needed: a file in memory is measured as it is added, a file on disk is
 * read twice, once for its CRC and once to copy it, so a video is never held whole. Names are UTF-8 (flag bit 11).
 * Pictures are already compressed and are stored; other files in memory may be deflated. No zip64: an archive stops at
 * 4 GB and 65535 files.
 */
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { crc32, deflateRawSync } from 'node:zlib'

const LIMIT = 0xffffffff
const TOO_LARGE = '压缩包超过 4 GB，请分批导出'

/** Date and time in MS-DOS form, local time, as zip keeps them. */
function dos(date: Date): { time: number; date: number } {
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
    date: ((Math.max(1980, date.getFullYear()) - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  }
}

interface Entry {
  name: Buffer
  method: number
  crc: number
  stored: number
  size: number
  offset: number
  stamp: { time: number; date: number }
}

export class ZipWriter {
  readonly #write: (chunk: Uint8Array) => Promise<void>
  readonly #entries: Entry[] = []
  #offset = 0

  /** `write` takes each piece of the archive in order and resolves when it can take the next. */
  constructor(write: (chunk: Uint8Array) => Promise<void>) {
    this.#write = write
  }

  async #out(chunk: Uint8Array): Promise<void> {
    this.#offset += chunk.length
    if (this.#offset > LIMIT) throw new Error(TOO_LARGE)
    await this.#write(chunk)
  }

  async add(name: string, data: Uint8Array, deflate = false, date = new Date()): Promise<void> {
    const body = deflate ? deflateRawSync(data) : data
    await this.#head(name, { method: deflate ? 8 : 0, crc: crc32(data), stored: body.length, size: data.length }, date)
    await this.#out(body)
  }

  /** Adds the file at `path`, stored, reading it in pieces; it must not change while it is added. */
  async addFile(name: string, path: string, date = new Date()): Promise<void> {
    const { size } = await stat(path)
    // Refused before any of it is written, rather than after copying up to 4 GB that cannot be kept.
    if (this.#offset + 30 + Buffer.byteLength(name, 'utf8') + size > LIMIT) throw new Error(TOO_LARGE)
    // An empty file has no byte range to read: `end` would be -1.
    const pieces = () => (size === 0 ? [] : createReadStream(path, { start: 0, end: size - 1 }))
    let crc = 0
    for await (const piece of pieces()) crc = crc32(piece as Buffer, crc)
    await this.#head(name, { method: 0, crc, stored: size, size }, date)
    let copied = 0
    for await (const piece of pieces()) {
      copied += (piece as Buffer).length
      await this.#out(piece as Buffer)
    }
    if (copied !== size) throw new Error(`${name} 在打包时变短了`)
  }

  /** Writes an entry's local header; its data follows. */
  async #head(name: string, data: Pick<Entry, 'method' | 'crc' | 'stored' | 'size'>, date: Date): Promise<void> {
    if (this.#entries.length === 0xffff) throw new Error('压缩包最多 65535 个文件，请分批导出')
    const entry: Entry = { name: Buffer.from(name, 'utf8'), ...data, offset: this.#offset, stamp: dos(date) }
    const head = Buffer.alloc(30)
    head.writeUInt32LE(0x04034b50, 0)
    head.writeUInt16LE(20, 4)
    head.writeUInt16LE(0x0800, 6)
    head.writeUInt16LE(entry.method, 8)
    head.writeUInt16LE(entry.stamp.time, 10)
    head.writeUInt16LE(entry.stamp.date, 12)
    head.writeUInt32LE(entry.crc, 14)
    head.writeUInt32LE(entry.stored, 18)
    head.writeUInt32LE(entry.size, 22)
    head.writeUInt16LE(entry.name.length, 26)
    await this.#out(Buffer.concat([head, entry.name]))
    this.#entries.push(entry)
  }

  /** Writes the central directory; the archive is complete after it. */
  async finish(): Promise<void> {
    const start = this.#offset
    const records = this.#entries.map((e) => {
      const record = Buffer.alloc(46)
      record.writeUInt32LE(0x02014b50, 0)
      // Made on Unix: unzip reads the names of an archive made on MS-DOS as code page 437 whatever the UTF-8 flag says.
      record.writeUInt16LE((3 << 8) | 20, 4)
      record.writeUInt16LE(20, 6)
      record.writeUInt16LE(0x0800, 8)
      record.writeUInt16LE(e.method, 10)
      record.writeUInt16LE(e.stamp.time, 12)
      record.writeUInt16LE(e.stamp.date, 14)
      record.writeUInt32LE(e.crc, 16)
      record.writeUInt32LE(e.stored, 20)
      record.writeUInt32LE(e.size, 24)
      record.writeUInt16LE(e.name.length, 28)
      // A regular file readable by all, writable by its owner.
      record.writeUInt32LE((0o100644 << 16) >>> 0, 38)
      record.writeUInt32LE(e.offset, 42)
      return Buffer.concat([record, e.name])
    })
    const directory = Buffer.concat(records)
    await this.#out(directory)
    const end = Buffer.alloc(22)
    end.writeUInt32LE(0x06054b50, 0)
    end.writeUInt16LE(this.#entries.length, 8)
    end.writeUInt16LE(this.#entries.length, 10)
    end.writeUInt32LE(directory.length, 12)
    end.writeUInt32LE(start, 16)
    await this.#out(end)
  }
}
