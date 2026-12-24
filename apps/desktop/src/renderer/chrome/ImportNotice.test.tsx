import type { BackendInfo, ImportReport, Session } from '@picreation/kernel/shared/api'
import type { MachineInfo } from '@picreation/kernel/shared/calls/machines'
import { defaultRecipe, IMAGE, type Recipe } from '@picreation/kernel/shared/image'
import { expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { commandsOf, mount } from '../fakeDom'
import { View } from '../canvas/view'
import { CANVAS, placeAt } from '../places/places'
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
vi.mock(import('../unsaved'), async (original) => (await import('../fakeUnsaved')).forgetful(await original()))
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
  expect(commandsOf(execute)).toEqual([{ command: 'image.setRecipes', args: { items: [swapped('a'), swapped('b')] } }])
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
  expect({ said, sent: commandsOf(execute), ran: runOn.mock.calls }).toEqual({
    said: ['关闭', '改到 机房 运行', '换成默认模型'],
    sent: [{ command: 'image.setRecipes', args: { items: [taken('a'), taken('b')] } }],
    ran: [['sdxl-base', `gpu@${ROOM}`]],
  })
})

const SOURCE = 'https://huggingface.co/acme/detail'

/** The report of the sample board, which lacks the one model, LoRA or VAE of kind `kind`, recorded as from `sources`. */
const lacking = (kind: 'model' | 'lora' | 'vae', sources = [SOURCE]): ImportReport => {
  const ref = { model: SDXL, lora: LORA, vae: VAE }[kind]
  return { ...report, models: [{ ref, name: 'Detail', kind, sources, present: false }] }
}

it.each([
  ['LoRA', 'lora', { loras: [] }],
  ['VAE', 'vae', { vae: '' }],
] as const)(
  'offers only to remove a missing %s, even with a source recorded, which takes it out of every picture in one step',
  async (label, kind, removed) => {
    const execute = vi
      .spyOn(api, 'execute')
      .mockClear()
      .mockResolvedValue({ ok: true, rev: 1 } as never)
    const page = mount(<ImportNotice view={new View()} store={sample(['mine'])} report={lacking(kind)} close={() => undefined} />)
    await page.settle()
    const said = page.said()
    await page.click(`移除这个 ${label}`)
    const items = ['a', 'b', 'c'].map((id) => ({ id, recipe: removed }))
    expect({ said, links: page.links(), sent: commandsOf(execute) }).toEqual({
      said: ['关闭', `移除这个 ${label}`],
      links: [],
      sent: [{ command: 'image.setRecipes', args: { items } }],
    })
  },
)

it('greys 换成默认模型 as 未安装 when nothing here can run a picture, and leads to the 引擎与平台 instead of a download', async () => {
  const store = sample([])
  const page = mount(<ImportNotice view={new View()} store={store} report={lacking('model')} close={() => undefined} />)
  await page.settle()
  const said = page.said()
  await page.click('去引擎与平台')
  expect({ said, place: store.state.place }).toEqual({
    said: ['关闭', '换成默认模型未安装', '去引擎与平台'],
    place: { ...placeAt('engine'), from: CANVAS },
  })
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

it('an import notice whose last missing model is swapped from under the pointer closes once read after the pointer leaves', async () => {
  vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  const close = vi.fn()
  const store = sample(['mine'])
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const page = mount(<ImportNotice view={new View()} store={store} report={report} close={close} />)
    await page.settle()
    await page.fire('pointerover', 'import-notice')
    await page.click('换成默认模型')
    const swapped = Object.values(store.state.doc.nodes).map((n) => {
      const r = n.params['recipe'] as Recipe
      return [n.id, { ...n, params: { ...n.params, recipe: { ...r, model: 'mine' } } }]
    })
    await page.settle(() => store.set({ doc: { ...store.state.doc, nodes: Object.fromEntries(swapped) } }))
    // The pointer comes onto something else. What it was on is gone, so no `pointerout`, by which React tells of a leave.
    await page.tell('pointerover', {})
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
