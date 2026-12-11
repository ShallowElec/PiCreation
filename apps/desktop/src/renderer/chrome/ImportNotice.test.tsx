import type { BackendInfo, ImportReport, Session } from '@picreation/kernel/shared/api'
import type { MachineInfo } from '@picreation/kernel/shared/calls/machines'
import { defaultRecipe, IMAGE, type Recipe } from '@picreation/kernel/shared/image'
import type { SiteShellRule } from '@picreation/kernel/shared/sites'
import { expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { View } from '../canvas/view'
import { placeAt } from '../places/places'
import { Store } from '../store'
import { ImportNotice, READ_MS } from './ImportNotice'

const frames = vi.hoisted((): FrameRequestCallback[] => [])

// The page in a browser, which has no shell: the page's modules read the window and location at import. React checks
// the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  // Nothing on the page changes but through React, so nothing is watched.
  vi.stubGlobal(
    'MutationObserver',
    class {
      observe() {}
      disconnect() {}
    },
  )
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  // A frame comes only when a test brings it (`nextFrame`).
  vi.stubGlobal('requestAnimationFrame', (draw: FrameRequestCallback) => frames.push(draw))
  vi.stubGlobal('cancelAnimationFrame', () => undefined)
})
const nextFrame = () => frames.splice(0).forEach((draw) => draw(0))
// Nothing is laid out, so whether the notice covers what it must not hide is what a test says.
const covering = vi.hoisted(() => ({ now: false }))
vi.mock(import('./overlap'), () => ({ overlapsAny: () => covering.now }))

const SDXL = `sha256:${'a'.repeat(64)}`

/** This machine runs `models`, on one backend, or nothing. */
const offering = (models: string[]): BackendInfo =>
  ({
    models: models.map((id) => ({ id, name: id.toUpperCase(), backend: 'local', tiers: [], capabilities: ['text-to-image'] })),
    backends: [
      {
        id: 'local',
        name: '本机',
        plugin: 'local',
        ready: true,
        offers: { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] },
      },
    ],
    runsOn: {},
  }) as unknown as BackendInfo

const LORA = `sha256:${'b'.repeat(64)}`
const VAE = `sha256:${'c'.repeat(64)}`

const recipe = (model: string): Recipe => ({
  ...defaultRecipe({ model, tier: '', width: 512, height: 512, count: 1 }, offering([]), '灯塔'),
  model,
  loras: [{ id: LORA, strength: 1 }],
  vae: VAE,
})

/**
 * The sample board's three pictures, two of them of the model this machine lacks, all with a LoRA and a VAE it lacks,
 * on a machine that runs `runs`.
 */
function sample(runs: string[]) {
  const picture = (id: string, model: string) => ({
    id,
    type: IMAGE,
    position: { x: 0, y: 0 },
    params: { name: id, recipe: recipe(model), results: [], current: 0, size: 320 },
  })
  const nodes = [picture('a', SDXL), picture('b', SDXL), picture('c', 'other')]
  return new Store(
    {
      project: { name: '示例项目', dir: '/projects/sample' },
      document: { nodes: Object.fromEntries(nodes.map((n) => [n.id, n])), edges: {} },
      rev: 0,
      runs: [],
      backend: offering(runs),
      settings: { model: 'mine', tier: '', width: 512, height: 512, count: 1 },
      models: { models: [] },
      preferences: {},
      contributions: { entries: [] },
      plugins: { plugins: [], problems: [] },
      downloads: { downloads: [] },
      principal: { scopes: ['view', 'edit', 'run'] },
    } as unknown as Session,
    { state: 'idle' },
  )
}

const report: ImportReport = {
  dir: '/projects/sample',
  name: '示例项目',
  pictures: 3,
  models: [
    { ref: SDXL, name: 'SDXL base', kind: 'model', sources: ['https://huggingface.co/stabilityai/sdxl'], present: false },
    { ref: 'other', name: 'Other', kind: 'model', sources: [], present: true },
  ],
  plugins: [],
}

it('names each missing model on one line with one action, which puts the default model in its place in one step', async () => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  const page = mount(<ImportNotice view={new View()} store={sample(['mine'])} report={report} close={() => undefined} />)
  await page.settle()
  expect(page.text()).toContain('缺 1 项')
  expect(page.text()).toContain('SDXL base')
  expect(page.said()).toEqual(['关闭', '换成默认模型'])
  await page.click('换成默认模型')
  const swapped = (id: string) => ({ id, recipe: expect.objectContaining({ model: 'mine' }) })
  expect(execute.mock.calls).toEqual([[{ command: 'image.setRecipes', args: { items: [swapped('a'), swapped('b')] } }]])
})

const ROOM = 'm-aaaaaaaaaa'

/** The sample board on a machine that runs `mine`, beside remote machine 机房, which alone holds SDXL base. */
function heldRemotely() {
  const store = sample(['mine'])
  const here = store.state.backend
  const remote = `gpu@${ROOM}`
  const machine: MachineInfo = {
    id: ROOM,
    name: '机房',
    transport: { kind: 'direct', url: 'http://127.0.0.1:9' },
    billed: false,
    state: { state: 'connected' },
    engines: [{ id: remote, name: 'gpu', ready: true }],
    models: 1,
  }
  const nodes = Object.fromEntries(
    Object.values(store.state.doc.nodes).map((n) => {
      const r = n.params['recipe'] as Recipe
      const refs = r.model === SDXL ? [{ kind: 'model' as const, name: 'SDXL base' }] : []
      return [n.id, { ...n, params: { ...n.params, recipe: { ...r, refs } } }]
    }),
  )
  store.set({
    backend: {
      ...here,
      models: [...here.models, { id: 'sdxl-base', name: 'SDXL base', backend: remote, tiers: [], capabilities: ['text-to-image'] }],
      backends: [...here.backends, { ...here.backends[0]!, id: remote, name: 'gpu（机房）', machine: ROOM }],
    },
    machines: { keyProtection: 'keychain', machines: [machine] },
    doc: { ...store.state.doc, nodes },
  })
  return store
}

it('offers to run a model only a remote machine holds there before 换成默认模型, taking it into each picture that names it', async () => {
  const execute = vi
    .spyOn(api, 'execute')
    .mockClear()
    .mockResolvedValue({ ok: true, rev: 1 } as never)
  const runOn = vi.spyOn(api, 'runOn').mockResolvedValue(undefined)
  const page = mount(<ImportNotice view={new View()} store={heldRemotely()} report={report} close={() => undefined} />)
  await page.settle()
  const said = page.said()
  await page.click('改到 机房 运行')
  const taken = (id: string) => ({ id, recipe: expect.objectContaining({ model: 'sdxl-base' }) })
  expect({ said, sent: execute.mock.calls, ran: runOn.mock.calls }).toEqual({
    said: ['关闭', '改到 机房 运行', '换成默认模型'],
    sent: [[{ command: 'image.setRecipes', args: { items: [taken('a'), taken('b')] } }]],
    ran: [['sdxl-base', `gpu@${ROOM}`]],
  })
})

const HF = 'https://huggingface.co/acme/detail-lora'
const HUGGING_FACE: SiteShellRule = {
  id: 'hf',
  name: 'Hugging Face',
  home: 'https://huggingface.co/',
  hosts: ['huggingface.co'],
  signIn: [],
  downloads: [],
}

/** The report of the sample board, which lacks the one model, LoRA or VAE of kind `kind`, recorded as from `sources`. */
const lacking = (kind: 'model' | 'lora' | 'vae', sources: string[]): ImportReport => {
  const ref = { model: SDXL, lora: LORA, vae: VAE }[kind]
  return { ...report, models: [{ ref, name: 'Detail', kind, sources, present: false }] }
}

it.each([
  ['a missing LoRA', 'lora'],
  ['a missing VAE', 'vae'],
] as const)('leads %s to 发现 at the model page it was recorded from, to download it', async (_, missing) => {
  vi.spyOn(api, 'siteRules').mockResolvedValue([HUGGING_FACE])
  const store = sample(['mine'])
  const page = mount(<ImportNotice view={new View()} store={store} report={lacking(missing, [HF])} close={() => undefined} />)
  await page.settle()
  await page.click('下载')
  expect(store.state.place).toEqual({ place: 'models', section: 'sites', page: HF })
})

it('greys 换成默认模型 as 未安装 when nothing here can run a picture, and leads to the 引擎与平台 instead of a download', async () => {
  vi.spyOn(api, 'siteRules').mockResolvedValue([HUGGING_FACE])
  const store = sample([])
  const page = mount(<ImportNotice view={new View()} store={store} report={lacking('model', [HF])} close={() => undefined} />)
  await page.settle()
  const said = page.said()
  await page.click('去引擎与平台')
  expect({ said, place: store.state.place }).toEqual({ said: ['关闭', '换成默认模型未安装', '去引擎与平台'], place: placeAt('engine') })
})

it('opens a recorded address of no known site in a new tab, to download the model there', async () => {
  vi.spyOn(api, 'siteRules').mockResolvedValue([HUGGING_FACE])
  const elsewhere = 'https://example.com/detail.safetensors'
  const page = mount(
    <ImportNotice view={new View()} store={sample(['mine'])} report={lacking('lora', [elsewhere])} close={() => undefined} />,
  )
  await page.settle()
  expect(page.links()).toEqual([{ name: '下载', href: elsewhere }])
})

it('searches the 模型库 for a missing LoRA whose source the project does not record', async () => {
  vi.spyOn(api, 'siteRules').mockResolvedValue([HUGGING_FACE])
  const store = sample(['mine'])
  const page = mount(<ImportNotice view={new View()} store={store} report={lacking('lora', [])} close={() => undefined} />)
  await page.settle()
  await page.click('在模型库中查看')
  expect(store.state.place).toEqual({ place: 'models', section: 'models', search: 'Detail' })
})

it.each([
  ['closes by itself once read when nothing it lists has a way forward', [], false, true],
  ['stays while the pointer is on it', [], true, false],
  ['stays while a missing model can be swapped for the default', report.models, false, false],
] as const)('an import notice %s', async (_, models, hovered, closed) => {
  const close = vi.fn()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const page = mount(
      <ImportNotice view={new View()} store={sample(['mine'])} report={{ ...report, models: [...models] }} close={close} />,
    )
    await page.settle()
    if (hovered) await page.fire('pointerover', 'import-notice')
    await page.settle(() => vi.advanceTimersByTime(READ_MS))
  } finally {
    vi.useRealTimers()
  }
  expect(close.mock.calls.length > 0).toBe(closed)
})

it('an import notice closes once read after its last missing model is swapped from under the pointer, which never leaves it', async () => {
  vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  const close = vi.fn()
  const store = sample(['mine'])
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const page = mount(<ImportNotice view={new View()} store={store} report={report} close={close} />)
    await page.settle()
    // The page says where the pointer is: off the notice once the line it was on is gone.
    await page.fire('pointerover', 'import-notice', {}, { matches: () => false })
    await page.click('换成默认模型')
    const swapped = Object.values(store.state.doc.nodes).map((n) => {
      const r = n.params['recipe'] as Recipe
      return [n.id, { ...n, params: { ...n.params, recipe: { ...r, model: 'mine' } } }]
    })
    await page.settle(() => store.set({ doc: { ...store.state.doc, nodes: Object.fromEntries(swapped) } }))
    await page.settle(() => vi.advanceTimersByTime(READ_MS))
  } finally {
    vi.useRealTimers()
  }
  expect(close).toHaveBeenCalled()
})

it('an import notice folded away waits to close until it unfolds, then for the whole time it takes to read', async () => {
  const close = vi.fn()
  const view = new View()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    covering.now = true
    const page = mount(<ImportNotice view={view} store={sample(['mine'])} report={{ ...report, models: [] }} close={close} />)
    await page.settle(nextFrame)
    await page.settle(() => vi.advanceTimersByTime(READ_MS))
    const folded = close.mock.calls.length
    covering.now = false
    view.setCamera({ x: 10, y: 0, z: 1 })
    await page.settle(nextFrame)
    await page.settle(() => vi.advanceTimersByTime(READ_MS - 1))
    const early = close.mock.calls.length
    await page.settle(() => vi.advanceTimersByTime(1))
    expect([folded, early, close.mock.calls.length]).toEqual([0, 0, 1])
  } finally {
    covering.now = false
    vi.useRealTimers()
  }
})
