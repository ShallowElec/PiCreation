import { lstat, mkdtemp, readFile, readlink, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, deflateRawSync, gzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { extract } from './extract'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-extract-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

/** A zip of `files`, each stored or deflated; `says` is the unpacked size the headers give instead of the true one. */
function zip(files: { name: string; data: string; deflate?: boolean; says?: number }[]): Buffer {
  const locals: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const f of files) {
    const raw = Buffer.from(f.data)
    const body = f.deflate ? deflateRawSync(raw) : raw
    const name = Buffer.from(f.name)
    const fields = (b: Buffer, at: number) => {
      b.writeUInt16LE(f.deflate ? 8 : 0, at)
      b.writeUInt32LE(crc32(raw), at + 6)
      b.writeUInt32LE(body.length, at + 10)
      b.writeUInt32LE(f.says ?? raw.length, at + 14)
      b.writeUInt16LE(name.length, at + 18)
    }
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    fields(local, 8)
    const entry = Buffer.alloc(46)
    entry.writeUInt32LE(0x02014b50, 0)
    fields(entry, 10)
    entry.writeUInt32LE(offset, 42)
    locals.push(local, name, body)
    central.push(entry, name)
    offset += 30 + name.length + body.length
  }
  const size = central.reduce((n, b) => n + b.length, 0)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(files.length, 10)
  end.writeUInt32LE(size, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, ...central, end])
}

interface TarEntry {
  name: string
  data?: string
  type?: string
  link?: string
  mode?: number
}
/** A tar of `entries`; names too long for the header go in a PAX record before them. */
function tar(entries: TarEntry[]): Buffer {
  const header = (e: TarEntry, size: number) => {
    const h = Buffer.alloc(512)
    h.write(e.name.slice(0, 100), 0)
    h.write(`${(e.mode ?? 0o644).toString(8).padStart(7, '0')}\0`, 100)
    h.write(`${size.toString(8).padStart(11, '0')}\0`, 124)
    h.write(e.type ?? '0', 156)
    h.write(e.link ?? '', 157)
    h.write('ustar\u000000', 257)
    h.fill(' ', 148, 156)
    h.write(
      `${h
        .reduce((n, b) => n + b, 0)
        .toString(8)
        .padStart(6, '0')}\0 `,
      148,
    )
    return h
  }
  const block = (data: Buffer) => Buffer.concat([data, Buffer.alloc((512 - (data.length % 512)) % 512)])
  const out: Buffer[] = []
  for (const e of entries) {
    if (e.name.length > 100) {
      const record = ` path=${e.name}\n`
      const pax = Buffer.from(`${record.length + String(record.length + 3).length}${record}`)
      out.push(header({ name: 'PaxHeader', type: 'x' }, pax.length), block(pax))
    }
    const data = Buffer.from(e.data ?? '')
    out.push(header(e, data.length), block(data))
  }
  return Buffer.concat([...out, Buffer.alloc(1024)])
}

const long = `${'deep/'.repeat(30)}uv`

describe('extract', () => {
  it.each([
    ['a stored zip entry', 'a.zip', zip([{ name: 'bin/uv.exe', data: 'stored' }]), 'bin/uv.exe', 'stored'],
    ['a deflated zip entry', 'a.zip', zip([{ name: 'lib/a.dll', data: 'x'.repeat(5000), deflate: true }]), 'lib/a.dll', 'x'.repeat(5000)],
    ['a tar.gz entry with a long PAX name', 'a.tgz', gzipSync(tar([{ name: long, data: 'uv' }])), long, 'uv'],
    [
      'a GNU long name',
      'a.tar',
      tar([
        { name: '././@LongLink', type: 'L', data: long },
        { name: 'short', data: 'gnu' },
      ]),
      long,
      'gnu',
    ],
  ])('unpacks %s', async (_, file, bytes, path, content) => {
    await writeFile(join(dir, file), bytes)
    await extract(join(dir, file), join(dir, 'out'))
    expect(await readFile(join(dir, 'out', path), 'utf8')).toBe(content)
  })

  it('keeps the executable bit and links that stay inside', async () => {
    const archive = tar([
      { name: 'bin/moss-server', data: '#!', mode: 0o755 },
      { name: 'lib/libm.so.2', data: 'lib' },
      { name: 'lib/libm.so.1', type: '2', link: 'libm.so.2' },
    ])
    await writeFile(join(dir, 'e.tar'), archive)
    await extract(join(dir, 'e.tar'), join(dir, 'out'))
    // Windows has no executable bit to keep.
    const executable = ((await stat(join(dir, 'out/bin/moss-server'))).mode & 0o111) === 0o111
    expect(executable || process.platform === 'win32').toBe(true)
    expect(await readlink(join(dir, 'out/lib/libm.so.1'))).toBe('libm.so.2')
  })

  it('unpacks only the entries asked for', async () => {
    await writeFile(
      join(dir, 'w.zip'),
      zip([
        { name: 'nvidia/lib/libcublasLt.so.13', data: 'lt' },
        { name: 'nvidia/lib/libcublas.so.13', data: 'no' },
      ]),
    )
    await extract(join(dir, 'w.zip'), join(dir, 'out'), { only: (p) => p.endsWith('libcublasLt.so.13') })
    expect(await readFile(join(dir, 'out/nvidia/lib/libcublasLt.so.13'), 'utf8')).toBe('lt')
    await expect(stat(join(dir, 'out/nvidia/lib/libcublas.so.13'))).rejects.toThrow()
  })

  // The folder's fault comes first, even for bytes refused at once: work left running after the refusal would fail
  // later with nobody awaiting it, which the test run reports as an unhandled rejection.
  it('reports a target folder it cannot make before refusing bytes that are no archive', async () => {
    await writeFile(join(dir, 'file'), 'in the way')
    await writeFile(join(dir, 'picture.png'), 'png')
    await expect(extract(join(dir, 'picture.png'), join(dir, 'file', 'out'))).rejects.toMatchObject({ syscall: 'mkdir' })
  })

  it('stops a zip entry as soon as it unpacks to more than its header says', async () => {
    await writeFile(join(dir, 'bomb.zip'), zip([{ name: 'big', data: '\0'.repeat(1 << 20), deflate: true, says: 10 }]))
    await expect(extract(join(dir, 'bomb.zip'), join(dir, 'out'))).rejects.toThrow(/大小不对/)
    // Stopped before its file opened, an entry leaves none.
    expect(
      await stat(join(dir, 'out/big')).then(
        (s) => s.size,
        () => 0,
      ),
    ).toBeLessThanOrEqual(10)
  })

  it.each([
    ['a path that climbs out', [{ name: '../evil', data: 'x' }]],
    ['an absolute path', [{ name: '/tmp/evil', data: 'x' }]],
    ['a link that points out', [{ name: 'l', type: '2', link: '../../etc/passwd' }]],
    [
      'a link that climbs out through another link',
      [
        { name: 'a/u', type: '2', link: '..' },
        { name: 'a/v', type: '2', link: 'u/../../x' },
      ],
    ],
  ])('refuses %s', async (_, entries) => {
    await writeFile(join(dir, 'bad.tar'), tar(entries as TarEntry[]))
    await expect(extract(join(dir, 'bad.tar'), join(dir, 'out'))).rejects.toThrow()
    await expect(lstat(join(dir, 'evil'))).rejects.toThrow()
    await expect(lstat(join(dir, 'x'))).rejects.toThrow()
  })
})
