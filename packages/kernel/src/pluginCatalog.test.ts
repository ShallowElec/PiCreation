import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Net } from './net/service'
import { PluginCatalog } from './pluginCatalog'

const KEY = generateKeyPairSync('ed25519')
const OTHER = generateKeyPairSync('ed25519')

let dir: string
let logged: [string, string][]
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-catalog-'))
  logged = []
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const offline = () => Promise.reject(new Error('no network'))

/**
 * A catalog published at `<dir>/catalog.json.published` that trusts KEY, keeping its good copy in `file`, by default
 * `<dir>/catalog.json`; or published at `source` and read through `fetch`.
 */
const catalogAt = ({
  file = join(dir, 'catalog.json'),
  source = join(dir, 'catalog.json.published'),
  fetch = offline as Net['fetch'],
} = {}) =>
  new PluginCatalog({
    file,
    source,
    publicKey: KEY.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    net: { fetch, download: offline },
    log: (level, message) => logged.push([level, message]),
    changed: () => {},
  })

/**
 * Publishes a catalog made at `generated`, listing plugin `id`, and blocking `blocked`, signed by `key`; `edit` changes
 * its bytes after signing.
 */
async function publish(
  generated: string,
  { id = 'acme.tool', blocked = [] as unknown[], key = KEY.privateKey as KeyObject, edit = (b: Buffer) => b } = {},
): Promise<void> {
  const entry = { id, name: '工具', version: '1.0.0', size: 3, sha256: 'a'.repeat(64), url: `${id}-1.0.0.zip` }
  const bytes = Buffer.from(JSON.stringify({ schemaVersion: 1, generated, plugins: [entry], blocked }))
  await writeFile(join(dir, 'catalog.json.published.sig'), sign(null, bytes, key).toString('base64'))
  await writeFile(join(dir, 'catalog.json.published'), edit(bytes))
}

const ids = (catalog: PluginCatalog) => catalog.entries().map((e) => e.id)

describe('PluginCatalog', () => {
  it.each([
    ['one byte changed', { edit: (b: Buffer) => Buffer.from(b.toString().replace('acme.evil', 'acme.evim')) }],
    ['signed with another key', { key: OTHER.privateKey }],
  ])('a catalog with %s is refused, and the last good one kept', async (_, tamper) => {
    const catalog = catalogAt()
    await publish('2026-11-01T00:00:00.000Z')
    await catalog.refresh()
    await publish('2026-11-02T00:00:00.000Z', { id: 'acme.evil', ...tamper })
    await catalog.refresh()
    expect(ids(catalog)).toEqual(['acme.tool'])
    expect(logged).toEqual([['error', expect.stringContaining('its signature does not verify')]])
    const restarted = catalogAt()
    await restarted.load()
    expect(ids(restarted)).toEqual(['acme.tool'])
  })

  it('a catalog older than the one in use is refused, so a mirror cannot bring back one from before a block', async () => {
    const catalog = catalogAt()
    await publish('2026-11-02T00:00:00.000Z')
    await catalog.refresh()
    await publish('2026-11-01T00:00:00.000Z', { id: 'acme.older' })
    await catalog.refresh()
    expect(ids(catalog)).toEqual(['acme.tool'])
    expect(logged).toEqual([['error', expect.stringContaining('before the one in use')]])
  })

  it('a catalog that cannot be kept in the data folder is still used, and the log says why', async () => {
    await writeFile(join(dir, 'not-a-folder'), '')
    const catalog = catalogAt({ file: join(dir, 'not-a-folder', 'catalog.json') })
    await publish('2026-11-01T00:00:00.000Z')
    await catalog.refresh()
    expect(ids(catalog)).toEqual(['acme.tool'])
    expect(logged).toEqual([['error', expect.stringContaining('could not keep the plugin catalog')]])
  })

  it.each([
    ['answers', 200, [false, false]],
    ['cannot be reached', 503, [false, false, true, true]],
  ])('the mirrors are asked only once the origin fails: when it %s, the requests ask for mirrors %j', async (_, status, asked) => {
    await publish('2026-11-01T00:00:00.000Z')
    const mirrors: boolean[] = []
    const fetch: Net['fetch'] = async (url, init) => {
      mirrors.push(init?.mirrors ?? false)
      const file = join(dir, `catalog.json.published${url.endsWith('.sig') ? '.sig' : ''}`)
      return init?.mirrors || status === 200 ? new Response(new Uint8Array(await readFile(file))) : new Response(null, { status })
    }
    const catalog = catalogAt({ source: 'https://catalog.example.com/catalog.json', fetch })
    await catalog.refresh()
    expect(ids(catalog)).toEqual(['acme.tool'])
    expect(mirrors).toEqual(asked)
  })

  it.each([
    ['*', '3.1.4', true],
    ['1.2.3', '1.2.3', true],
    ['1.2.3', '1.2.4', false],
    ['^1.2.0', '1.9.0', true],
    ['^1.2.0', '2.0.0', false],
    ['^0.2.0', '0.3.0', false],
  ])('a block of versions %s covers version %s: %s', async (versions, version, covered) => {
    const catalog = catalogAt()
    await publish('2026-11-01T00:00:00.000Z', { blocked: [{ id: 'acme.tool', versions, reason: '含恶意代码' }] })
    await catalog.refresh()
    expect(catalog.blocked('acme.tool', version)).toBe(covered ? '含恶意代码' : undefined)
    expect(catalog.blocked('acme.other', version)).toBeUndefined()
  })
})
