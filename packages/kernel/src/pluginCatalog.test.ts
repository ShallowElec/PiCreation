import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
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

/** A catalog published at `<dir>/catalog.json.published` that trusts KEY, keeping its good copy in `<dir>/catalog.json`. */
const catalogAt = () =>
  new PluginCatalog({
    file: join(dir, 'catalog.json'),
    source: join(dir, 'catalog.json.published'),
    publicKey: KEY.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    net: { fetch: () => Promise.reject(new Error('no network')), download: () => Promise.reject(new Error('no network')) },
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
