import { describe, expect, it } from 'vitest'
import type { AskAnswer, AskRequest } from '../shared/ask'
import type { SiteOffer } from '../shared/sites'
import type { CallerContext, ToolContext, ToolDef } from '../tools/registry'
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

function setup(answer: AskAnswer) {
  const asked: AskRequest[] = []
  const downloads: unknown[] = []
  const parts: SiteToolParts = {
    offerAt: async (url) => (url === PAGE ? { offer: shown } : { none: true }),
    pageOf: async (sha256) => (sha256 === HASH ? PAGE : null),
    offer: (id) => (id === kept.id ? kept : undefined),
    async download(request) {
      downloads.push(request)
      return { queued: ['d1'], already: [] }
    },
    async ask(request) {
      asked.push(request)
      return answer
    },
  }
  const tools = siteTools(parts)
  // The tools read only who calls them, so the rest of a dispatcher's context is left out.
  const caller: CallerContext = { actor: 'agent:a', client: 'tab', signal: new AbortController().signal, progress: () => undefined }
  /** Calls the tool `name` with `args` checked as the dispatcher checks them. */
  const call = (name: string, args: unknown) => {
    const def = tools.find((t) => t.name === name) as ToolDef
    return def.run(def.input.parse(args), caller as ToolContext)
  }
  return { call, asked, downloads }
}

describe('find_model_on_site', () => {
  it.each([{ url: PAGE }, { sha256: HASH.toUpperCase() }])('returns the offer of a page (%o)', async (args) => {
    const { call } = setup({ action: 'cancel' })
    const result = await call('find_model_on_site', args)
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
  it('asks the calling page with the name and size before queuing', async () => {
    const { call, asked, downloads } = setup({ action: 'accept', values: {} })
    const result = await call('download_model', { offer: 'o1', files: ['fp32'] })
    expect(asked).toMatchObject([{ title: '下载 Pixel（4.0 GB）到模型库？', client: 'tab', origin: { kind: 'agent' } }])
    expect(downloads).toEqual([{ offer: 'o1', files: ['fp32'] }])
    expect(JSON.parse(result.text)).toEqual({ queued: ['d1'], already: [] })
  })

  it.each(['decline', 'cancel', 'timeout', 'unavailable'] as const)('is denied without a yes (%s)', async (action) => {
    const { call, asked, downloads } = setup({ action })
    const result = await call('download_model', { offer: 'o1', files: ['fp16', 'fp32'] })
    expect(asked).toHaveLength(1)
    expect(downloads).toEqual([])
    expect(result.isError).toBe(true)
  })
})
