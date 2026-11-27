import { describe, expect, it } from 'vitest'
import type { SiteOffer } from '../shared/sites'
import type { ToolContext, ToolDef } from '../tools/registry'
import type { KitOffer } from './kit'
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
  files: [file('fp16', 2 * GB), file('fp32', 4 * GB)],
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
    async download(request) {
      downloads.push(request)
      return { queued: ['d1'], already: [] }
    },
  }
  const tools = siteTools(parts)
  // The tools read nothing of the dispatcher's context.
  const ctx = {} as ToolContext
  const def = (name: string) => tools.find((t) => t.name === name) as ToolDef
  /** Calls the tool `name` with `args` checked as the dispatcher checks them. */
  const call = (name: string, args: unknown) => def(name).run(def(name).input.parse(args), ctx)
  /** What the dispatcher asks the person before the call runs. */
  const confirm = (name: string, args: unknown) => def(name).confirm?.(def(name).input.parse(args), ctx)
  return { tools, call, confirm, downloads }
}

it('lets only a caller that holds manage use either tool, as their calls need manage', () => {
  expect(setup().tools.map((t) => [t.name, t.manage])).toEqual([
    ['find_model_on_site', true],
    ['download_model', true],
  ])
})

describe('find_model_on_site', () => {
  it.each([{ url: PAGE }, { sha256: HASH.toUpperCase() }])('returns the offer of a page (%o)', async (args) => {
    const result = await setup().call('find_model_on_site', args)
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
  it('asks with the name, total size and file names, and queues those files once let through', async () => {
    const { call, confirm, downloads } = setup()
    const args = { offer: 'o1', files: ['fp16', 'fp32'] }
    expect(confirm('download_model', args)).toMatchObject({
      title: '下载 Pixel（6.0 GB）到模型库？',
      details: [{ text: 'fp16.safetensors' }, { text: 'fp32.safetensors' }],
    })
    expect(downloads).toEqual([])
    expect(JSON.parse((await call('download_model', args)).text)).toEqual({ queued: ['d1'], already: [] })
    expect(downloads).toEqual([args])
  })

  it.each([
    ['an offer the kernel no longer keeps', { offer: 'o9', files: ['fp16'] }, 'not-found'],
    ['a file the offer does not have', { offer: 'o1', files: ['fp8'] }, 'invalid'],
    ['a group the offer does not have', { offer: 'o1', group: 'all' }, 'invalid'],
  ])('refuses %s before asking', (_, args, code) => {
    expect(() => setup().confirm('download_model', args)).toThrow(expect.objectContaining({ code }))
  })
})
