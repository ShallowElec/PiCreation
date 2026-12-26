import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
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

/** Writes `<root>/<parent>/<name>/manifest.json`, and its host.ts unless `host` is false. */
async function plugin(parent: string, name: string, manifest: unknown, host = true): Promise<string> {
  const dir = join(root, parent, name)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'manifest.json'), typeof manifest === 'string' ? manifest : JSON.stringify(manifest))
  if (host) await writeFile(join(dir, 'host.ts'), 'export function activate() {}\n')
  return dir
}

const manifest = (id: string) => ({
  schemaVersion: 2,
  id,
  version: '1.0.0',
  name: id,
  engines: { '@picreation/plugin-api': `^${API_VERSION}` },
  host: 'host.ts',
})

const problemsOf = async (parent: string) =>
  (await discoverPlugins([join(root, parent)])).problems.map((p) => [relative(root, p.dir), p.reason.split('\n')[0]])

describe('discoverPlugins', () => {
  it('finds plugins in every folder, linked plugin folders too, and resolves their host entries', async () => {
    const a = await plugin('one', 'a', manifest('test.a'))
    const b = await plugin('elsewhere', 'b', manifest('test.b'))
    await mkdir(join(root, 'two'))
    await symlink(b, join(root, 'two', 'b'), 'junction') // junctions need no extra rights on Windows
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
    await mkdir(join(root, 'one', 'e'))
    expect(await problemsOf('one')).toEqual([
      [join('one', 'b'), `标识 test.same 已被 ${join(root, 'one', 'a')} 使用`],
      [join('one', 'c'), 'manifest.json 不是有效的 JSON'],
      [join('one', 'd'), 'manifest.json 有误：version：version must be major.minor.patch'],
      [join('one', 'e'), '缺少 manifest.json'],
    ])
  })

  it('keeps what JSON.parse said of a manifest beside the words for it, and nothing beside what the app found itself', async () => {
    await plugin('one', 'a', '{ not json')
    await plugin('one', 'b', { ...manifest('test.b'), version: 'one' })
    const { problems } = await discoverPlugins([join(root, 'one')])
    expect(problems.map((p) => p.detail)).toEqual([expect.stringContaining('in JSON at position 2'), undefined])
  })

  it('accepts a host entry whose name starts with two dots', async () => {
    const dir = await plugin('one', 'dots', { ...manifest('test.dots'), host: '..host.ts' }, false)
    await writeFile(join(dir, '..host.ts'), 'export function activate() {}\n')
    expect((await discoverPlugins([join(root, 'one')])).plugins.map((p) => p.entry)).toEqual([join(dir, '..host.ts')])
  })

  it('refuses a host entry that is missing or that a link takes outside the plugin folder', async () => {
    await plugin('one', 'missing', manifest('test.missing'), false)
    const escaping = await plugin('one', 'escaping', { ...manifest('test.escaping'), host: 'lib/host.ts' }, false)
    await mkdir(join(root, 'outside'))
    await writeFile(join(root, 'outside', 'host.ts'), 'export function activate() {}\n')
    await symlink(join(root, 'outside'), join(escaping, 'lib'), 'junction')
    expect(await problemsOf('one')).toEqual([
      [join('one', 'escaping'), '缺少 manifest.json 的 host 指定的文件：lib/host.ts'],
      [join('one', 'missing'), '缺少 manifest.json 的 host 指定的文件：host.ts'],
    ])
  })

  it.each([
    ['higher', 'installed', '1.1.0'],
    ['the same', 'built-in', '1.0.0'],
    ['lower', 'built-in', '0.9.0'],
  ])(
    'an installed copy of a built-in plugin with a %s version puts the %s copy in use, with no problem reported',
    async (_, used, version) => {
      await plugin('built-in', 'a', manifest('test.a'))
      await plugin('installed', 'test.a', { ...manifest('test.a'), version })
      const updates = { bundled: join(root, 'built-in'), installed: [join(root, 'installed')] }
      const { plugins, problems, shadowed, superseded } = await discoverPlugins([updates.bundled, ...updates.installed], updates)
      expect(plugins.map((p) => relative(root, p.dir))).toEqual([
        used === 'installed' ? join('installed', 'test.a') : join('built-in', 'a'),
      ])
      expect(shadowed.map((p) => relative(root, p.dir))).toEqual(used === 'installed' ? [join('built-in', 'a')] : [])
      expect(superseded.map((p) => relative(root, p.dir))).toEqual(used === 'installed' ? [] : [join('installed', 'test.a')])
      expect(problems).toEqual([])
    },
  )

  it('loads EasyTier only from an explicit install, even when developing against the catalog source folder', async () => {
    const optional = manifest('picreation.easytier')
    await plugin('built-in', 'easytier', optional)
    const dir = await plugin('installed', optional.id, optional)
    const updates = { bundled: join(root, 'built-in'), installed: [join(root, 'installed')] }
    const found = await discoverPlugins([updates.bundled, ...updates.installed], updates)
    expect(found.plugins.map((p) => p.dir)).toEqual([dir])
    expect(found.superseded).toEqual([])
  })

  it('refuses a page module that is missing from the plugin folder', async () => {
    await plugin('one', 'no-ui', { ...manifest('test.no-ui'), ui: 'ui/index.js' })
    expect(await problemsOf('one')).toEqual([[join('one', 'no-ui'), '缺少 manifest.json 的 ui 指定的文件：ui/index.js']])
  })
})
