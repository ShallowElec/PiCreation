/**
 * Unpacks .zip, .tar, .tar.gz and .tgz archives without the system's tools, which differ between machines (GNU tar
 * reads no .zip, Windows has no unzip). The format is read from the file's first bytes, not its name. Nothing lands
 * outside the target folder: absolute paths and `..` are refused, a file is never written through a link that leads
 * out, and links are made last and checked where they really point. On POSIX a file keeps its executable bits.
 */
import { createReadStream, createWriteStream } from 'node:fs'
import { chmod, copyFile, mkdir, open, readlink, realpath, rm, symlink } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip, createInflateRaw } from 'node:zlib'

export interface ExtractOptions {
  /**
   * Only entries whose path (with `/` separators) this accepts are unpacked. `size` is the bytes the archive says the
   * entry unpacks to; a zip entry that would unpack to more stops there, so a caller can refuse a size before any of it
   * is written.
   */
  only?: (path: string, size: number) => boolean
}

const inside = (root: string, path: string) => {
  const rel = relative(root, path)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/** An entry's place under `root`; throws for a name that would leave it. Empty for the archive's root itself. */
function placeOf(root: string, name: string): string | null {
  const clean = name.replace(/\\/g, '/')
  if (clean.startsWith('/') || /^[A-Za-z]:/.test(clean)) throw new Error(`压缩包里有绝对路径：${name}`)
  const parts = clean.split('/').filter((p) => p && p !== '.')
  if (parts.includes('..')) throw new Error(`压缩包里有跳出目录的路径：${name}`)
  return parts.length ? join(root, ...parts) : null
}

class Unpacker {
  readonly root: string
  /** Where the root really is, links followed. */
  readonly #real: string
  readonly #links: { path: string; target: string }[] = []
  readonly #only: ExtractOptions['only']

  private constructor(root: string, real: string, only: ExtractOptions['only']) {
    this.root = root
    this.#real = real
    this.#only = only
  }

  /**
   * Makes the root and finds where it really is before any entry is read. Started in a constructor instead, the work
   * would outlive an archive refused at once: its caller removes the folder, which the late `realpath` then fails on
   * with nobody to hear it, or the late `mkdir` makes again.
   */
  static async open(root: string, only: ExtractOptions['only']): Promise<Unpacker> {
    const path = resolve(root)
    await mkdir(path, { recursive: true })
    return new Unpacker(path, await realpath(path), only)
  }

  /** Whether the entry of `size` bytes at `path` is unpacked. */
  #keeps(path: string, size: number): boolean {
    return !this.#only || this.#only(relative(this.root, path).split('\\').join('/'), size)
  }

  /** Where entry `name` of `size` bytes goes, or null when it is skipped; its folder exists and really lies inside the root. */
  async place(name: string, size: number, folder = false): Promise<string | null> {
    const path = placeOf(this.root, name)
    // With a filter, folders come only with the files that are kept.
    if (!path || (this.#only && (folder || !this.#keeps(path, size)))) return null
    await mkdir(folder ? path : dirname(path), { recursive: true })
    if (!inside(this.#real, await realpath(folder ? path : dirname(path)))) throw new Error(`压缩包里的路径经链接跳出了目录：${name}`)
    return folder ? null : path
  }

  async file(name: string, size: number, mode: number | null, data: (into: NodeJS.WritableStream) => Promise<void>): Promise<void> {
    const path = await this.place(name, size)
    if (!path) return
    await rm(path, { force: true })
    await data(createWriteStream(path))
    if (mode !== null && process.platform !== 'win32') await chmod(path, (mode & 0o777) | 0o600)
  }

  async link(name: string, size: number, target: string): Promise<void> {
    const path = placeOf(this.root, name)
    if (!path || !this.#keeps(path, size)) return
    if (isAbsolute(target) || !inside(this.root, resolve(dirname(path), target))) throw new Error(`压缩包里的链接指向目录外：${name}`)
    this.#links.push({ path, target })
  }

  async copyOf(name: string, size: number, existing: string): Promise<void> {
    const from = placeOf(this.root, existing)
    const path = await this.place(name, size)
    if (from && path) await copyFile(from, path)
  }

  /** Makes the links, now that what they point to is there, and keeps only those that really stay inside. */
  async finish(): Promise<void> {
    for (const { path, target } of this.#links) {
      await mkdir(dirname(path), { recursive: true })
      await rm(path, { force: true })
      // Windows lets only administrators and developer mode make links; a copy serves the same file.
      await symlink(target, path).catch((error: unknown) => {
        if (process.platform !== 'win32') throw error
        return copyFile(resolve(dirname(path), target), path)
      })
    }
    for (const { path } of this.#links) {
      // A link to nothing is refused too: where it points could be made outside later.
      const to = await realpath(path).catch(() => null)
      if (!to || !inside(this.#real, to)) {
        await rm(path, { force: true })
        throw new Error(`压缩包里的链接指向目录外：${relative(this.root, path)} → ${await readlink(path).catch(() => '')}`)
      }
    }
  }
}

/** Unpacks `archive` into `into`, which is made if needed. */
export async function extract(archive: string, into: string, options: ExtractOptions = {}): Promise<void> {
  const head = Buffer.alloc(512)
  const handle = await open(archive, 'r')
  const { bytesRead } = await handle.read(head, 0, 512, 0).finally(() => handle.close())
  const unpacker = await Unpacker.open(into, options.only)
  if (head.readUInt32LE(0) === 0x04034b50 || head.readUInt32LE(0) === 0x06054b50) await unzip(archive, unpacker)
  else if (head[0] === 0x1f && head[1] === 0x8b) await untar(createReadStream(archive).pipe(createGunzip()), unpacker)
  else if (bytesRead === 512 && head.toString('latin1', 257, 262) === 'ustar') await untar(createReadStream(archive), unpacker)
  else throw new Error('不认识这种压缩包：只支持 .zip、.tar 和 .tar.gz')
  await unpacker.finish()
}

/**
 * Passes an entry's bytes on, failing as soon as they are more than `size`, the size its header gives, and at the end
 * when they are fewer: a deflated entry can unpack to far more than it says, and nothing past its size is written.
 */
function sized(name: string, size: number): Transform {
  let seen = 0
  const wrong = () => new Error(`ZIP 里的 ${name} 解出来大小不对`)
  return new Transform({
    transform(chunk: Buffer, _, done) {
      seen += chunk.length
      if (seen > size) done(wrong())
      else done(null, chunk)
    },
    flush(done) {
      done(seen === size ? null : wrong())
    },
  })
}

async function unzip(archive: string, unpacker: Unpacker): Promise<void> {
  const handle = await open(archive, 'r')
  try {
    const { size } = await handle.stat()
    const tail = Buffer.alloc(Math.min(size, 65_557))
    await handle.read(tail, 0, tail.length, size - tail.length)
    const end = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
    if (end < 0) throw new Error('ZIP 文件不完整：找不到目录')
    const count = tail.readUInt16LE(end + 10)
    const length = tail.readUInt32LE(end + 12)
    const offset = tail.readUInt32LE(end + 16)
    if (count === 0xffff || offset === 0xffffffff) throw new Error('不支持 ZIP64 压缩包')
    const directory = Buffer.alloc(length)
    await handle.read(directory, 0, length, offset)
    for (let at = 0, i = 0; i < count; i++) {
      if (directory.readUInt32LE(at) !== 0x02014b50) throw new Error('ZIP 目录损坏')
      const madeBy = directory.readUInt16LE(at + 4) >> 8
      const flags = directory.readUInt16LE(at + 8)
      const method = directory.readUInt16LE(at + 10)
      const packed = directory.readUInt32LE(at + 20)
      const unpacked = directory.readUInt32LE(at + 24)
      const nameLength = directory.readUInt16LE(at + 28)
      const skip = nameLength + directory.readUInt16LE(at + 30) + directory.readUInt16LE(at + 32)
      const mode = madeBy === 3 ? directory.readUInt32LE(at + 38) >>> 16 : null
      const local = directory.readUInt32LE(at + 42)
      const name = directory.toString(flags & 0x800 ? 'utf8' : 'latin1', at + 46, at + 46 + nameLength)
      at += 46 + skip
      if (flags & 1) throw new Error(`不支持加密的 ZIP：${name}`)
      if (name.endsWith('/')) {
        await unpacker.place(name, 0, true)
        continue
      }
      const header = Buffer.alloc(30)
      await handle.read(header, 0, 30, local)
      const start = local + 30 + header.readUInt16LE(26) + header.readUInt16LE(28)
      // An empty entry has no byte range to read: `end` would come before `start`.
      const raw = () => (packed === 0 ? Readable.from([]) : createReadStream(archive, { start, end: start + packed - 1 }))
      if (method !== 0 && method !== 8) throw new Error(`不支持的 ZIP 压缩方式 ${method}：${name}`)
      const body = () => (method === 8 ? raw().pipe(createInflateRaw()) : raw())
      if (mode !== null && (mode & 0o170000) === 0o120000) {
        // A link's target is a path, which no system takes longer than this; reading a longer one only fills memory.
        if (unpacked > 4096) throw new Error(`ZIP 里的链接太长：${name}`)
        const chunks: Buffer[] = []
        await pipeline(body(), sized(name, unpacked), async (source: AsyncIterable<Buffer>) => {
          for await (const chunk of source) chunks.push(chunk)
        })
        await unpacker.link(name, unpacked, Buffer.concat(chunks).toString('utf8'))
        continue
      }
      await unpacker.file(name, unpacked, mode, (into) => pipeline(body(), sized(name, unpacked), into))
    }
  } finally {
    await handle.close()
  }
}

/** Reads a stream in exact amounts. */
class Reader {
  readonly #chunks: AsyncIterator<Buffer>
  #buffer: Buffer = Buffer.alloc(0)

  constructor(stream: Readable) {
    this.#chunks = stream[Symbol.asyncIterator]() as AsyncIterator<Buffer>
  }

  async #fill(): Promise<boolean> {
    const next = await this.#chunks.next()
    if (next.done) return false
    this.#buffer = this.#buffer.length ? Buffer.concat([this.#buffer, next.value]) : next.value
    return true
  }

  /** The next `n` bytes, or null at the end of the stream. */
  async take(n: number): Promise<Buffer | null> {
    while (this.#buffer.length < n) if (!(await this.#fill())) return null
    const out = this.#buffer.subarray(0, n)
    this.#buffer = this.#buffer.subarray(n)
    return out
  }

  /** The next `n` bytes as a stream, without holding them all. */
  pass(n: number): Readable {
    let left = n
    const next = async (): Promise<Buffer | null> => {
      if (left === 0) return null
      if (!this.#buffer.length && !(await this.#fill())) throw new Error('压缩包不完整')
      const piece = this.#buffer.subarray(0, Math.min(left, this.#buffer.length))
      this.#buffer = this.#buffer.subarray(piece.length)
      left -= piece.length
      return piece
    }
    return Readable.from(
      (async function* () {
        for (let piece = await next(); piece; piece = await next()) yield piece
      })(),
    )
  }
}

const text = (b: Buffer, at: number, length: number) => {
  const field = b.subarray(at, at + length)
  const end = field.indexOf(0)
  return field.toString('utf8', 0, end < 0 ? length : end)
}
/** A numeric tar field: octal text, or big-endian binary when its first bit is set. */
const number = (b: Buffer, at: number, length: number) =>
  b[at]! & 0x80 ? b.subarray(at + 1, at + length).reduce((n, byte) => n * 256 + byte, 0) : parseInt(text(b, at, length).trim() || '0', 8)

/** PAX records: `<length> <key>=<value>\n`, of which only path and linkpath matter here. */
function pax(data: Buffer): Record<string, string> {
  const records: Record<string, string> = {}
  for (const line of data.toString('utf8').split('\n')) {
    const match = /^\d+ ([^=]+)=(.*)$/s.exec(line)
    if (match) records[match[1]!] = match[2]!
  }
  return records
}

async function untar(stream: Readable, unpacker: Unpacker): Promise<void> {
  const reader = new Reader(stream)
  let extended: Record<string, string> = {}
  for (;;) {
    const header = await reader.take(512)
    if (!header || header.every((b) => b === 0)) break
    const size = number(header, 124, 12)
    const padding = (512 - (size % 512)) % 512
    const type = String.fromCharCode(header[156]!)
    const prefix = header.toString('latin1', 257, 262) === 'ustar' ? text(header, 345, 155) : ''
    const name = extended['path'] ?? (prefix ? `${prefix}/${text(header, 0, 100)}` : text(header, 0, 100))
    const link = extended['linkpath'] ?? text(header, 157, 100)
    if (type === 'x' || type === 'L' || type === 'K') {
      // Held in memory whole; a path takes far less, and a gzip that says more could fill memory.
      if (size > 1024 * 1024) throw new Error('压缩包里的扩展头太大')
      const data = (await reader.take(size + padding))?.subarray(0, size) ?? Buffer.alloc(0)
      if (type === 'x') extended = pax(data)
      else extended = { ...extended, [type === 'L' ? 'path' : 'linkpath']: text(data, 0, size) }
      continue
    }
    extended = {}
    if (type === '0' || type === '\0' || type === '7') {
      let consumed = false
      await unpacker.file(name, size, number(header, 100, 8), async (into) => {
        consumed = true
        await pipeline(reader.pass(size), into)
      })
      if (!consumed) for await (const _ of reader.pass(size));
    } else {
      if (type === '5') await unpacker.place(name, 0, true)
      else if (type === '2') await unpacker.link(name, size, link)
      else if (type === '1') await unpacker.copyOf(name, size, link)
      // Passed over, not taken: taking holds it all in memory.
      for await (const _ of reader.pass(size));
    }
    await reader.take(padding)
  }
}
