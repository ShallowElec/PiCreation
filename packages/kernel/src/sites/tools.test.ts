import { describe, expect, it } from 'vitest'
import type { SiteOffer } from '../shared/sites'
import type { ToolContext, ToolDef } from '../tools/registry'
import type { KitOffer } from './kit'
import { judge } from '../tools/acts'
import { Handles } from '../tools/handles'
import { siteTools, type SiteToolParts } from './tools'

const PAGE = 'https://site.example/models/42'
const HASH = 'ab'.repeat(32)
const GB = 2 ** 30

const file = (id: string, size: number) => ({
  id,
  name: `${id}.safetensors`,
  size,
  url: `https://site.example/dl/${id}`,
  path: `site/${id}.safetensors`,
  ref: {},
})

/** The offer the kernel keeps for PAGE, and what callers are shown of it. */
const kept: KitOffer = {
  id: 'o1',
  site: 'site',
  page: PAGE,
  card: { name: 'Pixel' },
  architecture: 'sdxl',
  files: [
    file('fp16', 2 * GB),
    file('fp32', 4 * GB),
    { ...file('pickled', GB), name: 'pickled.ckpt' },
    { ...file('owned', GB), sha256: HASH },
  ],
  groups: [],
  ref: {},
}
const shown: SiteOffer = {
  ...kept,
  files: [
    { id: 'fp16', name: 'fp16.safetensors', size: 2 * GB, kind: 'model', have: 'm7' },
    { id: 'fp32', name: 'fp32.safetensors', size: 4 * GB },
  ],
  groups: [],
}

function setup() {
  const downloads: unknown[] = []
  const parts: SiteToolParts = {
    offerAt: async (url) => (url === PAGE ? { offer: shown } : { none: true }),
    pageOf: async (sha256) => (sha256 === HASH ? PAGE : null),
    offer: (id) => (id === kept.id ? kept : undefined),
    has: (sha256) => sha256 === HASH,
    async download(request) {
      downloads.push(request)
      return { queued: ['d1'], already: [] }
    },
  }
  const tools = siteTools(parts)
  const sources: string[] = []
  // All the tools use of the dispatcher's context.
  const ctx = {
    outside: async (source) => void sources.push(source),
    handles: new Handles(),
    session: {} as ToolContext['session'],
    signal: new AbortController().signal,
  } as Partial<ToolContext> as ToolContext
  const def = (name: string) => tools.find((t) => t.name === name) as ToolDef
  /** Calls the tool `name` with `args` checked as the dispatcher checks them. */
  const call = (name: string, args: unknown) => def(name).run(def(name).input.parse(args), ctx)
  /** What 自动 has become of the call before it runs. */
  const judged = async (name: string, args: unknown) =>
    (await def(name).acts!(def(name).input.parse(args), ctx)).map((act) => judge(act, 'auto'))
  return { tools, call, judged, downloads, sources }
}

it('lets only a caller that holds admin use either tool, as their calls need admin', () => {
  expect(setup().tools.map((t) => [t.name, t.admin])).toEqual([
    ['find_model_on_site', true],
    ['download_model', true],
  ])
})

describe('find_model_on_site', () => {
  it.each([{ url: PAGE }, { sha256: HASH.toUpperCase() }])('returns the offer of a page (%o)', async (args) => {
    const { call, sources } = setup()
    const result = await call('find_model_on_site', args)
    // Names and words on a site are anybody's.
    expect(sources).toEqual([new URL(PAGE).host])
    expect(JSON.parse(result.text)).toEqual({
      offer: 'o1',
      name: 'Pixel',
      architecture: 'sdxl',
      files: [
        { id: 'fp16', name: 'fp16.safetensors', size: 2 * GB, kind: 'model', have: 'm7' },
        { id: 'fp32', name: 'fp32.safetensors', size: 4 * GB },
      ],
      groups: [],
    })
  })
})

describe('download_model', () => {
  it('tells the name, total size and file names, and queues those files once let through', async () => {
    const { call, judged, downloads } = setup()
    const args = { offer: 'o1', files: ['fp16', 'fp32'] }
    expect(await judged('download_model', args)).toMatchObject([
      { title: '下载模型', verdict: 'do', facts: ['Pixel（6.4 GB）', 'fp16.safetensors', 'fp32.safetensors'] },
    ])
    expect(downloads).toEqual([])
    expect(JSON.parse((await call('download_model', args)).text)).toEqual({ handle: 'r1' })
    expect(downloads).toEqual([args])
  })

  it.each([
    ['an offer the kernel no longer keeps', { offer: 'o9', files: ['fp16'] }, 'not-found'],
    ['a file the offer does not have', { offer: 'o1', files: ['fp8'] }, 'invalid'],
    ['a group the offer does not have', { offer: 'o1', group: 'all' }, 'invalid'],
  ])('refuses %s before asking', async (_, args, code) => {
    await expect(setup().judged('download_model', args)).rejects.toMatchObject({ code })
  })

  it.each([
    ['may hold code', 'pickled', ['code']],
    ['would replace the words of one the library has', 'owned', ['overwrite']],
  ])('is asked about when a file %s', async (_, id, risks) => {
    expect(await setup().judged('download_model', { offer: 'o1', files: [id] })).toMatchObject([{ verdict: 'ask', risks }])
  })
})
