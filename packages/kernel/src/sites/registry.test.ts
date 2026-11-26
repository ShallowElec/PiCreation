import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { API_VERSION, type Manifest } from '@picreation/plugin-api'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { APP_MANIFEST } from '../appManifest'
import { Contributions } from '../contributions'
import type { KitOffer } from './kit'
import { SiteRegistry } from './registry'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-sites-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const rule = (id: string, name = id) => ({
  schemaVersion: 1,
  id,
  name,
  home: `https://${id}.example/`,
  hosts: [`${id}.example`],
  pages: [
    {
      id: 'model',
      match: { hostname: `${id}.example`, pathname: '/m/:id' },
      offer: { card: { name: '{{params.id}}' }, files: { each: 'x[]', as: 'f', name: '{{f}}', path: '{{f}}', url: '{{f}}' } },
    },
  ],
})

/** A code-free plugin folder in `dir` whose manifest lists `site.json`, holding `file`, and may reach `hosts`. */
async function plugin(id: string, file: unknown, enabled = true, hosts: string[] | null = ['*']) {
  const at = join(dir, id)
  await mkdir(at)
  await writeFile(join(at, 'site.json'), JSON.stringify(file))
  const manifest: Manifest = {
    schemaVersion: 2,
    id,
    version: '0.1.0',
    name: id,
    engines: { '@picreation/plugin-api': `^${API_VERSION}` },
    contributes: { sites: ['site.json'] },
    ...(hosts ? { capabilities: { net: { hosts, reason: '读取模型网站' } } } : {}),
  }
  return { manifest, dir: at, builtIn: false, enabled }
}

describe('SiteRegistry', () => {
  it('rebuilds when a site plugin is enabled or disabled', async () => {
    const registry = new SiteRegistry(() => undefined)
    const index = new Contributions(APP_MANIFEST, () => registry.read(index))
    const ids = async () => (await registry.sites()).map((s) => [s.plugin, s.rule.id])

    const hub = await plugin('acme.hub', rule('hub'))
    const other = await plugin('acme.other', rule('other'), false)
    index.rebuild([hub, other])
    expect(await ids()).toEqual([['acme.hub', 'hub']])

    index.rebuild([
      { ...hub, enabled: false },
      { ...other, enabled: true },
    ])
    expect(await ids()).toEqual([['acme.other', 'other']])
  })

  it('keeps the first of two sites with one id and logs the other and a broken file', async () => {
    const problems: string[] = []
    const registry = new SiteRegistry((problem) => problems.push(problem))
    const index = new Contributions(APP_MANIFEST, () => registry.read(index))
    index.rebuild([
      await plugin('acme.first', rule('hub', 'First')),
      await plugin('acme.second', rule('hub', 'Second')),
      await plugin('acme.broken', { ...rule('broken'), hosts: [] }),
    ])
    expect((await registry.sites()).map((s) => s.rule.name)).toEqual(['First'])
    expect(problems).toEqual([
      'acme.second: site.json: site hub is already declared by acme.first',
      expect.stringMatching(/^acme\.broken: site\.json: .*hosts/s),
    ])
  })

  it.each([
    ['no net capability', false, null],
    ['the host but not its subdomains', false, ['hub.example']],
    ['another host', false, ['*.other.example']],
    ['the host and its subdomains', true, ['*.hub.example']],
    ['a domain the host is under', true, ['*.example']],
  ])('a site whose plugin declares %s is kept: %s', async (_, kept, hosts) => {
    const problems: string[] = []
    const registry = new SiteRegistry((problem) => problems.push(problem))
    const index = new Contributions(APP_MANIFEST, () => registry.read(index))
    index.rebuild([await plugin('acme.hub', rule('hub'), true, hosts)])
    expect((await registry.sites()).length).toBe(kept ? 1 : 0)
    expect(problems).toEqual(
      kept ? [] : ['acme.hub: site.json: site hub is on hub.example, which the plugin’s net capability does not allow'],
    )
  })

  it('forgets an offer after an hour, or once 200 newer ones are kept', () => {
    let now = 0
    const registry = new SiteRegistry(
      () => undefined,
      () => now,
    )
    const offer = (id: string): KitOffer => ({
      id,
      site: 'hub',
      page: 'https://hub.example/m/1',
      card: { name: id },
      files: [],
      groups: [],
      ref: {},
    })
    registry.keep(offer('old'))
    now = 60 * 60 * 1000 - 1
    expect(registry.offer('old')?.id).toBe('old')
    now += 1
    expect(registry.offer('old')).toBeUndefined()

    for (let i = 0; i <= 200; i++) registry.keep(offer(`o${i}`))
    expect(registry.offer('o0')).toBeUndefined()
    expect(registry.offer('o1')?.id).toBe('o1')
    expect(registry.offer('o200')?.id).toBe('o200')
  })
})
