/**
 * The bundles a remote machine runs. The worker bundle: what a remote machine runs as its worker, made from what this app
 * ships, not built again. It is
 * the kernel's built folder as `dist/` and the plugins a worker needs as `plugins/<folder>/`, in one tar archive, the
 * same for every remote OS and arch as it is plain JavaScript (sharp, the kernel's one native part, a worker never
 * loads). The archive is made the same way each time, files in order with no dates or owners, so the same app and
 * plugins give the same sha256, which names it on the machine and saves uploading it again.
 *
 * The server bundle: what a machine opened to several people runs, the server's release tarball of this app's version
 * for the machine's processor (`tools/server/`), which holds its own Node and the native parts built for Linux that a
 * worker bundle leaves out. This app does not ship it, so the machine fetches it from the release, as it does Node.
 */
import { createHash, randomBytes } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { lstat, mkdir, readdir, rename, rm } from 'node:fs/promises'
import { basename, join, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { RELEASES, serverAsset, type Release } from '../gateway/update'
import { KernelError } from '../shared/rpc'
import { NODE_ARCH } from './adding'

export interface Bundle {
  file: string
  sha256: string
  /** In bytes. */
  size: number
}

/**
 * What a plugin folder holds that the worker does not run, as the app's installer leaves it out too: dependencies of
 * the source tree (the plugin host strips TypeScript and bundles nothing), tests and build settings.
 */
const LEFT_OUT = [/(^|\/)node_modules(\/|$)/, /\.test\.ts$/, /(^|\/)test(\/|$)/, /(^|\/)tsconfig\.json$/, /(^|\/)package\.json$/]

const BLOCK = 512

interface Entry {
  /** Its path in the archive, with `/`. */
  name: string
  file: string
  size: number
  executable: boolean
}

/** The regular files under `dir` as `prefix/<path>`; links are left out, as they would point out of the bundle. */
async function filesOf(dir: string, prefix: string, keep: (path: string) => boolean): Promise<Entry[]> {
  const entries: Entry[] = []
  for (const name of await readdir(dir, { recursive: true })) {
    const path = name.split(sep).join('/')
    if (!keep(path)) continue
    const file = join(dir, name)
    const info = await lstat(file)
    if (info.isFile()) entries.push({ name: `${prefix}/${path}`, file, size: info.size, executable: (info.mode & 0o111) !== 0 })
  }
  return entries
}

/** A ustar number field: octal digits, zero-padded, then a NUL. */
function octal(value: number, length: number): string {
  return `${value.toString(8).padStart(length - 1, '0')}\0`
}

/** A 512-byte ustar header; dates, owners and groups are zero, so the archive depends on the files alone. */
function header(name: string, size: number, mode: number, type: '0' | 'x'): Buffer {
  const block = Buffer.alloc(BLOCK)
  block.write(name, 0, 100, 'utf8')
  block.write(octal(mode, 8), 100, 'ascii')
  block.write(octal(0, 8), 108, 'ascii')
  block.write(octal(0, 8), 116, 'ascii')
  block.write(octal(size, 12), 124, 'ascii')
  block.write(octal(0, 12), 136, 'ascii')
  block.write(type, 156, 'ascii')
  block.write('ustar\u000000', 257, 'ascii')
  // The checksum is summed with its own field as spaces.
  block.fill(' ', 148, 156)
  let sum = 0
  for (const byte of block) sum += byte
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii')
  return block
}

/** Zeros up to the next 512-byte boundary after `size` bytes. */
const padding = (size: number) => Buffer.alloc((BLOCK - (size % BLOCK)) % BLOCK)

/**
 * The header blocks of `entry`. A name of more than 100 bytes goes in a PAX header before it (`path=`), as tar has
 * read since POSIX.1-2001; its record's length counts its own digits.
 */
function headersOf(entry: Entry): Buffer[] {
  const mode = entry.executable ? 0o755 : 0o644
  if (Buffer.byteLength(entry.name) <= 100) return [header(entry.name, entry.size, mode, '0')]
  const field = ` path=${entry.name}\n`
  let length = Buffer.byteLength(field)
  while (String(length).length + Buffer.byteLength(field) !== length) length = String(length).length + Buffer.byteLength(field)
  const record = Buffer.from(`${length}${field}`)
  const short = Buffer.from(entry.name).subarray(0, 100).toString('utf8').replace(/�$/, '')
  return [
    header(`PaxHeader/${basename(short)}`.slice(0, 100), record.length, 0o644, 'x'),
    record,
    padding(record.length),
    header(short, entry.size, mode, '0'),
  ]
}

async function* archive(entries: Entry[]): AsyncGenerator<Buffer> {
  for (const entry of entries) {
    yield* headersOf(entry)
    let read = 0
    for await (const chunk of createReadStream(entry.file) as AsyncIterable<Buffer>) {
      read += chunk.length
      yield chunk
    }
    // A file that changed size while it was read would shift every header after it.
    if (read !== entry.size) throw new Error(`${entry.file} changed while the worker bundle was made`)
    yield padding(entry.size)
  }
  yield Buffer.alloc(2 * BLOCK)
}

/**
 * Makes the bundle of the kernel's built folder `kernel` and the plugins' folders, each under its plugin's id, into
 * `dir`, as `bundle-<sha256>.tar`, and removes the bundles made before it there.
 */
export async function makeBundle(dir: string, parts: { kernel: string; plugins: readonly { id: string; dir: string }[] }): Promise<Bundle> {
  const entries = [
    ...(await filesOf(parts.kernel, 'dist', () => true)),
    ...(
      await Promise.all(
        parts.plugins.map((plugin) => filesOf(plugin.dir, `plugins/${plugin.id}`, (path) => !LEFT_OUT.some((out) => out.test(path)))),
      )
    ).flat(),
  ].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  await mkdir(dir, { recursive: true })
  const part = join(dir, `.bundle-${randomBytes(4).toString('hex')}.part`)
  const hash = createHash('sha256')
  let size = 0
  try {
    await pipeline(
      archive(entries),
      async function* (chunks: AsyncIterable<Buffer>) {
        for await (const chunk of chunks) {
          hash.update(chunk)
          size += chunk.length
          yield chunk
        }
      },
      createWriteStream(part),
    )
    const sha256 = hash.digest('hex')
    const file = join(dir, `bundle-${sha256}.tar`)
    await rename(part, file)
    for (const name of await readdir(dir)) {
      if (/^bundle-[0-9a-f]{64}\.tar$/.test(name) && name !== basename(file)) await rm(join(dir, name), { force: true })
    }
    return { file, sha256, size }
  } finally {
    await rm(part, { force: true })
  }
}

/**
 * The server bundle of app version `version` for a machine on `arch` (`uname -m`): its sha256 as GitHub published it,
 * which only the origin is trusted for, and the sources to fetch it from, mirrors among them, which the hash makes safe.
 */
export async function serverRelease(
  version: string,
  arch: string,
  net: { json<T>(url: string): Promise<T>; sources(url: string, sha256: string): Promise<string[]> },
): Promise<{ urls: string[]; sha256: string }> {
  const cpu = NODE_ARCH[arch]
  if (!cpu) throw new KernelError('refused', `远程机器是 ${arch} 架构，服务器只有 x86_64 和 aarch64 的版本`)
  const asset = serverAsset(await net.json<Release>(`${RELEASES}/tags/v${version}`), cpu)
  return { urls: await net.sources(asset.url, asset.sha256), sha256: asset.sha256 }
}
