import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readSite, type Site, type SiteOfferDraft } from '@picreation/plugin-api'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { PluginHost } from '../pluginHost'
import type { SiteStep } from '../shared/sites'
import { matchPage, step, type HookCall, type KitOffer } from './kit'
import { siteHook } from './registry'

const rule: Site = (() => {
  const read = readSite({
    schemaVersion: 1,
    id: 'hub',
    name: 'Hub',
    home: 'https://hub.example/',
    hosts: ['hub.example'],
    hook: true,
    pages: [
      {
        id: 'model',
        match: { hostname: 'hub.example', pathname: '/m/:id' },
        requests: { model: { url: 'https://hub.example/api/{{params.id}}' } },
        offer: {
          card: { name: '{{model.name}}' },
          files: { each: 'model.files[]', as: 'f', name: '{{f}}', path: '{{f}}', url: 'https://hub.example/f/{{f}}' },
        },
      },
    ],
  })
  if (!read.ok) throw new Error(read.reason)
  return read.site
})()

const PAGE = 'https://hub.example/m/7'
const ANSWER = { model: { status: 200, body: { name: 'Model', files: ['a.safetensors'], author: 'ann' } } }

/** The step on PAGE once its request is answered, the offer made through `hook`. */
async function offerWith(hook: HookCall | undefined): Promise<SiteStep<KitOffer>> {
  return step(rule, matchPage([rule], PAGE)!, ANSWER, hook)
}

let dir: string
let host: PluginHost | undefined
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-site-hook-'))
})
afterEach(async () => {
  vi.useRealTimers()
  await host?.stop()
  host = undefined
  await rm(dir, { recursive: true, force: true })
})

/** A running process of plugin `test.hub`, whose host entry is `source`, and the lines it and the kernel log under it. */
async function hosted(source: string): Promise<{ host: PluginHost; said: string[] }> {
  const entry = join(dir, 'plugin.mjs')
  await writeFile(entry, source)
  const said: string[] = []
  const plugin = { id: 'test.hub', entry, dataDir: dir, settings: {}, credentials: {}, env: [] }
  const none = { backends: [], editSteps: [], exporters: [], importers: [], commands: [], agentTools: [], components: [] }
  host = new PluginHost({ ...plugin, ...none }, 'Hub', {
    catalog: () => {},
    restarting: () => {},
    library: () => {},
    status: () => {},
    log: (from, _, line) => from === 'test.hub' && said.push(line),
    ownFolders: () => [],
    shared: () => ({ models: { dir, models: [] }, families: {}, downloads: [], proxy: '' }),
    api: async () => undefined,
    emit: () => {},
    exited: () => {},
    silent: () => {},
    heard: () => {},
  })
  const started = host
  await expect.poll(() => started.status().state, { timeout: 10_000 }).toBe('active')
  return { host: started, said }
}

it('a site hook receives answers and returns a draft', async () => {
  // It renames the mapped file, adds one, and names the card after what it got.
  const { host } = await hosted(`export function activate(context) {
  context.sites.hook('hub', {
    offer: (answers, page, draft) => ({
      ...draft,
      card: { name: draft.card.name + ' by ' + answers.model.author, notes: page.id + ' ' + page.params.id },
      files: [
        ...draft.files.map((f) => ({ ...f, name: 'renamed' })),
        { name: 'added', url: 'https://hub.example/f/b.safetensors', path: 'b.safetensors' },
      ],
    }),
  })
}`)
  const hook = siteHook(
    { plugin: 'test.hub', rule },
    (_, ...call) => host.invoke(...call),
    () => {},
  )
  const next = await offerWith(hook)
  if (!('offer' in next)) throw new Error('no offer')
  expect(next.offer.card).toEqual({ name: 'Model by ann', notes: 'model 7' })
  expect(next.offer.files.map((f) => [f.name, f.path])).toEqual([
    ['renamed', 'hub/a.safetensors'],
    ['added', 'hub/b.safetensors'],
  ])
})

it.each([
  ['a file off the site', { url: 'https://evil.example/x.safetensors' }],
  ['plain http', { url: 'http://hub.example/x.safetensors' }],
  ['a URL with a user name', { url: 'https://me:pw@hub.example/x.safetensors' }],
  ['a URL that is no text', { url: 42 }],
  ['a path that climbs out', { path: '../other/x.safetensors' }],
  ['an absolute path', { path: '/etc/x.safetensors' }],
  ['a backslash path', { path: 'a\\..\\..\\x.safetensors' }],
  ['a file that is not a model', { path: 'a/run.sh' }],
  ['a file with no name', { name: ' ' }],
])('hook output is checked like declarative output: %s is dropped', async (_, bad) => {
  const good = { name: 'good', url: 'https://hub.example/f/good.safetensors', path: 'good.safetensors' }
  const draft = { card: { name: 'Model' }, files: [good, { ...good, path: 'x.safetensors', ...bad }] }
  const next = await offerWith(async () => draft)
  expect('offer' in next && next.offer.files.map((f) => f.path)).toEqual(['hub/good.safetensors'])
})

it('hook output is checked like declarative output: a page off the site gives no offer', async () => {
  const draft: SiteOfferDraft = { page: 'https://evil.example/m/7', card: { name: 'Model' }, files: [] }
  expect(await offerWith(async () => draft)).toEqual({ none: true })
})

it('a hook that times out gives no offer', async () => {
  const { host, said } = await hosted(
    "export function activate(context) { context.sites.hook('hub', { offer: () => new Promise(() => {}) }) }",
  )
  let asked!: () => void
  const sent = new Promise<void>((resolve) => (asked = resolve))
  const problems: string[] = []
  const hook = siteHook(
    { plugin: 'test.hub', rule },
    (_, ...call) => {
      const answer = host.invoke(...call)
      asked()
      return answer
    },
    (problem) => problems.push(problem),
  )
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const next = offerWith(hook)
  await sent
  vi.advanceTimersByTime(10_000)
  expect(await next).toEqual({ none: true })
  expect(problems).toEqual(['site hub: the hook made no offer: 插件「Hub」没有在 10 秒内回应'])
  expect(said).toEqual(['site:hub offer did not answer within 10 s, so it was cancelled'])
})
