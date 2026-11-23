import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { API_VERSION } from '@picreation/plugin-api'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { discoverPlugins } from './plugins'

let root: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'picreation-plugins-'))
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

async function plugin(parent: string, name: string, manifest: unknown): Promise<string> {
  const dir = join(root, parent, name)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'manifest.json'), typeof manifest === 'string' ? manifest : JSON.stringify(manifest))
  return dir
}

const manifest = (id: string) => ({
  schemaVersion: 1,
  id,
  version: '1.0.0',
  name: id,
  engines: { '@picreation/plugin-api': `^${API_VERSION}` },
  host: 'host.ts',
})

describe('discoverPlugins', () => {
  it('finds plugins in every folder and resolves their host entries', async () => {
    const a = await plugin('one', 'a', manifest('test.a'))
    await plugin('two', 'b', manifest('test.b'))
    const { plugins, problems } = await discoverPlugins([join(root, 'one'), join(root, 'two'), join(root, 'missing')])
    expect(problems).toEqual([])
    expect(plugins.map((p) => p.manifest.id)).toEqual(['test.a', 'test.b'])
    expect(plugins[0]?.entry).toBe(join(a, 'host.ts'))
  })

  it('reports unreadable and invalid manifests and a reused id, and keeps the first plugin with that id', async () => {
    await plugin('one', 'a', manifest('test.same'))
    await plugin('one', 'b', manifest('test.same'))
    await plugin('one', 'c', '{ not json')
    await plugin('one', 'd', { ...manifest('test.d'), version: 'one' })
    const { plugins, problems } = await discoverPlugins([join(root, 'one')])
    expect(plugins.map((p) => p.dir)).toEqual([join(root, 'one', 'a')])
    expect(problems.map((p) => [relative(root, p.dir), p.reason.split('\n')[0]])).toEqual([
      [join('one', 'b'), `id test.same is already used by ${join(root, 'one', 'a')}`],
      [join('one', 'c'), expect.stringContaining('manifest.json:')],
      [join('one', 'd'), expect.stringContaining('version must be major.minor.patch')],
    ])
  })
})
