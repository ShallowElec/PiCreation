import { createHash, generateKeyPairSync, verify } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { extract } from '../../../packages/kernel/src/extract.ts'
import { pack } from './pack.mjs'

const { privateKey, publicKey } = generateKeyPairSync('ed25519')
const manifest = (version = '1.0.0') =>
  JSON.stringify({ schemaVersion: 2, id: 'acme.tool', version, name: '工具', engines: { '@picreation/plugin-api': '^0.6.0' } })

let dir
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-pack-'))
  await write({ 'blocked.json': '[]', 'tool/manifest.json': manifest(), 'tool/host/index.ts': 'export function activate() {}' })
})
afterEach(async () => {
  vi.useRealTimers()
  await rm(dir, { recursive: true, force: true })
})

/** Writes `files` (paths relative to the fixture's plugins folder) into it. */
async function write(files) {
  for (const [file, text] of Object.entries(files)) {
    await mkdir(dirname(join(dir, 'plugins', file)), { recursive: true })
    await writeFile(join(dir, 'plugins', file), text)
  }
}

/** Packs the fixture into `out`, signed with `key`; resolves to the archives the published catalog lacks. */
const packInto = (out, published = null, key = privateKey) =>
  pack({
    plugins: join(dir, 'plugins'),
    out: join(dir, out),
    published,
    key,
    publicKey,
    baseUrl: 'https://example.com/plugins',
    generated: '2026-01-01T00:00:00.000Z',
  })
const catalogOf = async (out) => JSON.parse(await readFile(join(dir, out, 'catalog.json'), 'utf8'))

it('archives are deterministic', async () => {
  await packInto('a')
  // Later, and with the file touched since: neither the clock nor a file's time may reach the archive.
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(2030, 5, 6) })
  await utimes(join(dir, 'plugins/tool/host/index.ts'), new Date(), new Date())
  await packInto('b')
  expect(await readFile(join(dir, 'b/acme.tool-1.0.0.zip'))).toEqual(await readFile(join(dir, 'a/acme.tool-1.0.0.zip')))
})

it('the way archives are written has not changed', async () => {
  // A published version's bytes never change, so a change to this hash changes every plugin's archive: each plugin's
  // version must then be bumped, or the next publish refuses them all.
  await packInto('out')
  const zip = await readFile(join(dir, 'out/acme.tool-1.0.0.zip'))
  expect(createHash('sha256').update(zip).digest('hex')).toBe('e35397619f1eca6dc575982680321aea46e3b7e4833685db4bba9758f2ae7008')
})

it('tests and node_modules are left out', async () => {
  await write({
    'tool/node_modules/zod/index.js': '',
    'tool/test/fake.mjs': '',
    'tool/host/index.test.ts': '',
    'tool/tsconfig.json': '{}',
    'tool/package.json': '{}',
    'tool/README.md': '# 工具',
  })
  await packInto('out')
  await extract(join(dir, 'out/acme.tool-1.0.0.zip'), join(dir, 'unpacked'))
  const entries = await readdir(join(dir, 'unpacked'), { recursive: true, withFileTypes: true })
  const files = entries.filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name).slice(join(dir, 'unpacked/').length))
  expect(files.sort()).toEqual(['README.md', 'host/index.ts', 'manifest.json'])
})

it('the catalog signature verifies and detects tampering', async () => {
  await packInto('out')
  const bytes = await readFile(join(dir, 'out/catalog.json'))
  const signature = Buffer.from(await readFile(join(dir, 'out/catalog.json.sig'), 'utf8'), 'base64')
  expect(verify(null, bytes, publicKey, signature)).toBe(true)
  bytes[bytes.indexOf('1.0.0')] = '2'.charCodeAt(0)
  expect(verify(null, bytes, publicKey, signature)).toBe(false)
})

it('refuses a signing key that is not the trusted one', async () => {
  const other = generateKeyPairSync('ed25519').privateKey
  await expect(packInto('out', null, other)).rejects.toThrow('PLUGIN_CATALOG_KEY')
})

it('leaves the demo backend out of the catalog', async () => {
  const fake = JSON.stringify({ ...JSON.parse(manifest()), id: 'picreation.fake-backend', name: '演示后端' })
  await write({ 'fake-backend/manifest.json': fake })
  expect(await packInto('out')).toEqual([join(dir, 'out/acme.tool-1.0.0.zip')])
  expect((await catalogOf('out')).plugins.map((p) => p.id)).toEqual(['acme.tool'])
})

it('lists each plugin with the hash and size of its archive', async () => {
  await packInto('out')
  const zip = await readFile(join(dir, 'out/acme.tool-1.0.0.zip'))
  expect((await catalogOf('out')).plugins).toEqual([
    {
      id: 'acme.tool',
      name: '工具',
      version: '1.0.0',
      engines: { '@picreation/plugin-api': '^0.6.0' },
      size: zip.length,
      sha256: createHash('sha256').update(zip).digest('hex'),
      url: 'https://example.com/plugins/acme.tool-1.0.0.zip',
    },
  ])
})

it('carries what a manifest tells people about the plugin', async () => {
  const about = {
    description: '整理画布上的图片。',
    author: 'Acme',
    homepage: 'https://acme.example',
    repository: 'https://acme.example/src',
  }
  await write({ 'tool/manifest.json': JSON.stringify({ ...JSON.parse(manifest()), ...about }) })
  await packInto('out')
  expect((await catalogOf('out')).plugins[0]).toMatchObject(about)
})

it('uploads only the versions the published catalog does not have', async () => {
  await packInto('first')
  const published = await catalogOf('first')
  expect(await packInto('same', published)).toEqual([])
  await write({ 'tool/manifest.json': manifest('1.0.1'), 'tool/host/index.ts': 'export function activate() { return 1 }' })
  expect(await packInto('bumped', published)).toEqual([join(dir, 'bumped/acme.tool-1.0.1.zip')])
})

it('an existing version with another hash is refused', async () => {
  await packInto('first')
  const published = await catalogOf('first')
  await write({ 'tool/host/index.ts': 'export function activate() { return 1 }' })
  await expect(packInto('changed', published)).rejects.toThrow('bump its version')
})

it('blocked.json entries appear in the catalog', async () => {
  const blocked = [{ id: 'acme.bad', versions: '^1.2.0', reason: '会删除用户文件' }]
  await write({ 'blocked.json': JSON.stringify(blocked) })
  await packInto('out')
  expect((await catalogOf('out')).blocked).toEqual(blocked)
})

it.each([
  ['no reason', { id: 'acme.bad', versions: '*' }, 'reason'],
  ['a range the app cannot match', { id: 'acme.bad', versions: '>=1.0.0', reason: '恶意' }, 'versions'],
  ['no plugin id', { id: 'bad', versions: '*', reason: '恶意' }, 'id'],
])('refuses a block list entry with %s', async (_, entry, field) => {
  await write({ 'blocked.json': JSON.stringify([entry]) })
  await expect(packInto('out')).rejects.toThrow(field)
})
