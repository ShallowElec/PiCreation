import { STRUCK_REASON, type BackendInfo, type Contribution, type Session } from '@picreation/kernel/shared/api'
import { SERVER_MACHINE } from '@picreation/kernel/shared/calls/machines'
import { IMAGE } from '@picreation/kernel/shared/image'
import type { Step } from '@picreation/kernel/shared/steps'
import { createElement, Fragment } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { EditBar, EditTool } from './EditLayer'
import { cancelGesture } from './gesture'
import { chooseMaskMode, MaskPanel, MaskTool, mergeObject, polygonMask, resizeBrush } from './MaskTool'

// The page in a browser, which has no shell: the page's modules read the window and location at import. React checks
// the window for a focused iframe on each commit, and `act` warns unless told it runs in a test. Where a chip's menu
// opens is measured against the window.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('innerWidth', 1920)
  vi.stubGlobal('innerHeight', 1080)
})

const path = (...xy: number[]) => Array.from({ length: xy.length / 2 }, (_, i) => ({ x: xy[2 * i]!, y: xy[2 * i + 1]! }))

/** A mask of `width` pixels a row as rows of `#` (taken in) and `.`. */
const rows = (mask: Uint8Array, width: number) =>
  Array.from({ length: mask.length / width }, (_, y) => [...mask.subarray(y * width, (y + 1) * width)].map((v) => (v ? '#' : '.')).join(''))

it.each([
  ['a square', path(1, 1, 4, 1, 4, 3, 1, 3), ['.....', '.###.', '.###.', '.....']],
  ['the same square drawn the other way round', path(1, 3, 4, 3, 4, 1, 1, 1), ['.....', '.###.', '.###.', '.....']],
  ['a triangle, by the middles of its pixels', path(0, 0, 4, 0, 0, 4), ['###..', '##...', '#....', '.....']],
  ['an L, whose notch stays out', path(0, 0, 5, 0, 5, 2, 2, 2, 2, 4, 0, 4), ['#####', '#####', '##...', '##...']],
  [
    'a loop drawn over itself, which stays filled',
    path(0, 0, 5, 0, 5, 4, 1, 4, 1, 1, 4, 1, 4, 3, 0, 3),
    ['#####', '#####', '#####', '.####'],
  ],
  ['a path past the edges, cut at them', path(-3, -3, 9, -3, 9, 9, -3, 9), ['#####', '#####', '#####', '#####']],
  ['a line, which takes in nothing', path(0, 0, 5, 4), ['.....', '.....', '.....', '.....']],
])('a lasso fills the inside of its path and nothing outside: %s', (_, lasso, filled) => {
  expect(rows(polygonMask(lasso, 5, 4), 5)).toEqual(filled)
})

it.each([
  ['adds to the mask', false, [255, 255, 255, 0]],
  ['with its first click an exclude, takes away from it', true, [0, 255, 0, 0]],
])("an object's mask %s", (_, subtract, values) => {
  // Pixels: in the mask and the object; in the mask only; in the object only; in neither.
  const rgba = (...v: number[]) => Uint8ClampedArray.from(v.flatMap((x) => [x, x, x, 255]))
  const merged = mergeObject(rgba(255, 255, 0, 0), rgba(255, 0, 255, 0), subtract)
  expect([0, 1, 2, 3].map((i) => merged[i * 4])).toEqual(values)
})

const none = () => undefined

it.each([
  [
    'a brush stroke’s mask',
    async (store: Store, picture: string) => {
      const frame = { asset: picture, width: 4, height: 4 }
      const page = mount(createElement(EditTool, { store, id: 'p', step: 's', rect: { x: 0, y: 0, w: 4, h: 4 }, frame, inHand: true }))
      await page.fire('pointerdown', 'mask-tool', { button: 0, buttons: 1, pointerId: 1 })
      await page.fire('pointerup', 'mask-tool', { button: 0, pointerId: 1 })
      return page
    },
  ],
  [
    'the mask 反选 inverted',
    async (store: Store) => {
      // The pixels the inverted mask is made of, which the fake DOM's canvas takes and ignores.
      vi.stubGlobal(
        'ImageData',
        class {
          data: Uint8ClampedArray
          constructor(width: number, height: number) {
            this.data = new Uint8ClampedArray(width * height * 4)
          }
        },
      )
      vi.spyOn(api, 'checkSteps').mockResolvedValue([])
      const page = mount(
        createElement(EditBar, {
          store,
          id: 'p',
          step: 's',
          held: false,
          settings: true,
          back: '画布',
          onStep: none,
          onHold: none,
          onExit: none,
        }),
      )
      await page.click('反选')
      return page
    },
  ],
])('a setting of the step changed while %s is stored is kept when the mask arrives', async (_, start) => {
  const picture = `${'a'.repeat(64)}.png`
  const mask = `${'b'.repeat(64)}.png`
  const step = { id: 's', on: true, kind: 'test.steps:x', version: 1, settings: { area: null, count: 1 } } as Step
  const doc = (settings: Step['settings']) => ({
    nodes: {
      p: {
        id: 'p',
        type: IMAGE,
        position: { x: 0, y: 0 },
        params: {
          name: 'p',
          recipe: null,
          results: [{ asset: picture, width: 4, height: 4 }],
          current: 0,
          size: 260,
          steps: [{ ...step, settings }],
        },
      },
    },
    edges: {},
  })
  const session = {
    document: doc(step.settings),
    rev: 0,
    runs: [],
    backend: { models: [], backends: [] },
    plugins: { plugins: [] },
    principal: { scopes: ['view', 'edit', 'run'] },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const kind = {
    kind: 'editSteps',
    plugin: 'test.steps',
    id: 'x',
    enabled: true,
    data: {
      name: 'x',
      hue: 0,
      version: 1,
      media: ['image'],
      needs: [],
      defaults: step.settings,
      settings: { area: { type: 'mask', title: '' } },
    },
  }
  store.set({ contributions: { entries: [kind as unknown as Contribution] } })
  let stored: (asset: string) => void = () => undefined
  vi.spyOn(api, 'importImage').mockReturnValue(new Promise((resolve) => (stored = resolve)))
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: null })
  const page = await start(store, picture)
  // The kernel's word of another change to the step, made while the mask was on its way to the project.
  await page.settle(() => store.set({ doc: doc({ area: null, count: 4 }) }))
  await page.settle(() => stored(mask))
  expect(execute).toHaveBeenCalledExactlyOnceWith({
    command: 'image.setSteps',
    args: { id: 'p', steps: [{ ...step, settings: { area: mask, count: 4 } }] },
    baseRev: 0,
  })
})

afterEach(() => vi.restoreAllMocks())

/**
 * A mask tool on a 4×4 picture drawn 4 px wide at the page's corner, beside its panel, and the brush strokes its canvas
 * is told to draw: each from where to where, in which colour. The fake DOM's elements have no size and its canvases
 * draw nothing, so this one box has a size and this one canvas tells.
 */
function brush(onMask: (mask: string) => void = none) {
  const page = mount(null)
  vi.spyOn(Object.getPrototypeOf(document.body), 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, width: 4, height: 4 })
  const strokes: { from: number[]; to: number[]; colour: string; radius?: number }[] = []
  /** What the canvas is told to hold again, by `putImageData`: the pixels it gave back, named by when it gave them. */
  const restored: string[] = []
  let reads = 0
  const context = {
    strokeStyle: '',
    fillStyle: '',
    fillRect: none,
    beginPath: none,
    arc: (x: number, y: number, radius: number) => strokes.push({ from: [x, y], to: [x, y], colour: context.fillStyle, radius }),
    fill: none,
    stroke: none,
    getImageData: () => `read ${++reads}`,
    putImageData: (pixels: string) => void restored.push(pixels),
    moveTo: (x: number, y: number) => strokes.push({ from: [x, y], to: [], colour: context.strokeStyle }),
    lineTo: (x: number, y: number) => void (strokes.at(-1)!.to = [x, y]),
  }
  const make = document.createElement
  vi.spyOn(document, 'createElement').mockImplementation((tag: string) =>
    Object.assign(make(tag), tag === 'canvas' ? { getContext: () => context } : {}),
  )
  vi.spyOn(api, 'importImage').mockResolvedValue(`${'c'.repeat(64)}.png`)
  chooseMaskMode('brush')
  const session = { runs: [], backend: { models: [], backends: [] }, principal: { scopes: [] } }
  const panel = createElement(MaskPanel, {
    store: new Store(session as unknown as Session, { state: 'idle' }),
    description: undefined,
    mask: null,
    input: null,
    cannotSelect: undefined,
    inHand: true,
    onMode: none,
    onChange: none,
  })
  const tool = createElement(MaskTool, { style: {}, width: 4, height: 4, source: 'a', waits: false, mask: null, onMask })
  page.show(createElement(Fragment, null, panel, tool))
  const pointer = (type: string, id: number, at: number, altKey = false) =>
    page.fire(type, 'mask-tool', { button: 0, buttons: 1, pointerId: id, clientX: at, clientY: at, altKey })
  /** Turns the panel's 减选 to `on`, whatever an earlier test left it at. */
  const erase = async (on: boolean) => {
    const pressed = String(page.tagged('button').find((b) => b['aria-label'] === '减选')?.['aria-pressed']) === 'true'
    if (pressed !== on) await page.click('减选')
  }
  return { page, strokes, restored, pointer, erase }
}

/** A mask step of a 4×4 picture, in a session with nothing that runs. */
function masking(settings: Step['settings'] = { area: null }) {
  const step = { id: 's', on: true, kind: 'test.steps:x', version: 1, settings }
  const picture = { asset: `${'a'.repeat(64)}.png`, width: 4, height: 4 }
  const params = { name: 'p', recipe: null, results: [picture], current: 0, size: 260, steps: [step] }
  const document = { nodes: { p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} }
  const session = { document, rev: 0, runs: [], backend: { models: [], backends: [] }, principal: { scopes: [] } }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const data = { name: 'x', hue: 0, version: 1, media: ['image'], needs: [], defaults: {}, settings: { area: { type: 'mask', title: '' } } }
  const kind = { kind: 'editSteps', plugin: 'test.steps', id: 'x', enabled: true, data }
  store.set({ contributions: { entries: [kind as unknown as Contribution] } })
  const tool = (inHand: boolean) =>
    createElement(EditTool, { store, id: 'p', step: 's', rect: { x: 0, y: 0, w: 4, h: 4 }, frame: picture, inHand })
  return { store, picture, tool }
}

/**
 * 选择对象 in hand on that picture, beside its panel, as the app's owner sees them: the engine here has its model (184 MB)
 * still to fetch until `stand` says it is ready; with `platform`, fal can select too. `asked` is what looked for objects.
 */
async function objects(platform = false, scopes = ['admin']) {
  const { page, pointer } = brush()
  const { store, picture, tool } = masking()
  const model = (backend: string, id: string) => ({ id, name: id, backend, tiers: [], capabilities: ['segment'] })
  const stand = (ready: boolean, starting = false) => {
    const item = { id: 'sam', kind: 'model', name: 'SAM', size: 184e6, state: ready ? 'installed' : 'available', capabilities: ['segment'] }
    const engine = { id: 'onnx', name: 'ONNX Runtime', plugin: 'p', ready, library: { items: [item] } }
    const fal = { id: 'fal', name: 'fal', plugin: 'f', ready: true, cloud: true }
    const backend = {
      models: [...(ready ? [model('onnx', 'sam')] : []), ...(platform ? [model('fal', 'cloud:fal:sam')] : [])],
      backends: [engine, ...(platform ? [fal] : [])],
      runsOn: {},
      starting,
    }
    store.set({ backend: backend as unknown as BackendInfo })
  }
  store.set({ principal: { scopes } as unknown as Session['principal'], envs: [], components: [] })
  store.set({ preferences: { taskModels: {} } as Session['preferences'] })
  stand(false)
  vi.spyOn(api, 'savePreferences').mockResolvedValue(undefined)
  const select = vi.spyOn(api, 'selectObject').mockReturnValue(new Promise(() => undefined))
  const asked = () => select.mock.calls.map(([, points, ...on]) => [points.length, ...on])
  const panel = createElement(MaskPanel, {
    store,
    description: undefined,
    mask: null,
    input: picture,
    cannotSelect: undefined,
    inHand: true,
    onMode: none,
    onChange: none,
  })
  page.show(createElement(Fragment, null, panel, tool(true)))
  await page.click('选择对象')
  return { page, store, pointer, asked, stand: (...now: Parameters<typeof stand>) => page.settle(() => stand(...now)) }
}

it('the picture is looked at before the first click, once 选择对象 is in hand and what it needs is there', async () => {
  const { asked, stand } = await objects()
  const early = asked()
  await stand(true)
  expect({ early, then: asked() }).toEqual({ early: [], then: [[0]] })
})

it('an object clicked while what finds it is still being fetched is looked for once that is there', async () => {
  const { pointer, asked, stand } = await objects()
  await pointer('pointerdown', 1, 2)
  // Another engine starts meanwhile, during which none can be told to lack anything.
  await stand(false, true)
  const early = asked()
  await stand(true)
  expect({ early, then: asked() }).toEqual({ early: [], then: [[1]] })
})

it('a platform ready to select is offered in the card with its price, and gets the click that waits once it is chosen there', async () => {
  const { page, store, pointer, asked } = await objects(true)
  await pointer('pointerdown', 1, 2)
  const before = { asked: asked(), card: page.text().includes('首次使用需下载约 185 MB下载用 fal价格未知') }
  await page.click('用 fal价格未知')
  const { taskModels } = store.state.preferences
  expect({ before, taskModels, asked: asked(), card: page.text().includes('首次使用') }).toEqual({
    before: { asked: [], card: true },
    taskModels: { segment: { on: 'fal', model: 'cloud:fal:sam', prices: [] } },
    asked: [[1, { on: 'fal', model: 'cloud:fal:sam', prices: [] }]],
    card: false,
  })
})

it('a click kept while the model is fetched goes nowhere when the engine here gives up, and the card says why', async () => {
  const { page, store, pointer, asked } = await objects(true)
  await pointer('pointerdown', 1, 2)
  const { backend } = store.state
  const [engine, fal] = backend.backends
  const { library: _, ...crashed } = { ...engine!, problem: STRUCK_REASON }
  await page.settle(() => store.set({ backend: { ...backend, backends: [crashed, fal!] } }))
  const card = page.text().includes(`「ONNX Runtime」：${STRUCK_REASON}用 fal价格未知`)
  expect({ asked: asked(), card }).toEqual({ asked: [], card: true })
})

it('a server’s member, who installs nothing there, is asked too before a platform gets a click, and sees that it does', async () => {
  const { page, store, pointer, asked } = await objects(true, ['view', 'edit', 'run'])
  await page.settle(() => store.set({ server: {} as Session['server'] }))
  await pointer('pointerdown', 1, 2)
  const before = { asked: asked(), card: page.text().includes('「ONNX Runtime」：联系所有者安装用 fal价格未知') }
  await page.click('用 fal价格未知')
  await page.click('运行于：fal，价格未知')
  const list = page.text().includes('服务器')
  await page.click('服务器')
  expect({ before, list, taken: store.state.preferences.taskModels }).toEqual({
    before: { asked: [], card: true },
    list: true,
    taken: {},
  })
})

it('an engine of the server with a price is offered with it as a platform is, and gets no click before', async () => {
  const { page, store, pointer, asked } = await objects(false, ['view', 'edit', 'run'])
  const { backend } = store.state
  const prices = [{ tier: '', per: 'hour', amount: 6, currency: 'CNY' }]
  const priced = { id: 'd', name: 'Diffusers（服务器）', ownName: 'Diffusers', plugin: 'd', machine: SERVER_MACHINE, ready: true }
  const model = { id: 'sam2', name: 'SAM', backend: 'd', tiers: [], capabilities: ['segment'], prices }
  await page.settle(() =>
    store.set({ backend: { ...backend, models: [model], backends: [...backend.backends, priced] } as unknown as BackendInfo }),
  )
  await pointer('pointerdown', 1, 2)
  const before = { asked: asked(), card: page.text().includes('用 Diffusers¥6.00/小时') }
  await page.click('用 Diffusers¥6.00/小时')
  const named = asked()
  await page.click('运行于：Diffusers，¥6.00/小时')
  await page.click('自动')
  expect({ before, named, taken: store.state.preferences.taskModels }).toEqual({
    before: { asked: [], card: true },
    named: [[1, { on: 'd', model: 'sam2', prices }]],
    taken: {},
  })
})

it.each([
  ['is asked for again once it asks more', 5, [1], /用 falUS\$0\.05\/次/],
  ['holds when it asks less, and the row says what that is', 1, [1, 2], /^falUS\$0\.01\/次/],
])('a yes to a platform at its price %s', async (_, amount, clicks, says) => {
  const { page, store, pointer, asked } = await objects(true)
  const prices = (cents: number) => [{ tier: '', per: 'run' as const, amount: cents / 100, currency: 'USD' }]
  const list = (cents: number) =>
    page.settle(() => {
      const { backend } = store.state
      store.set({ backend: { ...backend, models: backend.models.map((m) => ({ ...m, prices: prices(cents) })) } })
    })
  await list(2)
  await pointer('pointerdown', 1, 2)
  await page.click('用 falUS$0.02/次')
  await list(amount)
  await pointer('pointerdown', 2, 2)
  const agreed = { on: 'fal', model: 'cloud:fal:sam', prices: prices(2) }
  expect([asked(), page.text()]).toEqual([clicks.map((n) => [n, agreed]), expect.stringMatching(says)])
})

it('a yes an older app kept, with no word of its price, is asked for again at the price there is', async () => {
  const { page, store, pointer, asked } = await objects(true)
  const { backend, preferences } = store.state
  const priced = backend.models.map((m) => ({ ...m, prices: [{ tier: '', per: 'run' as const, amount: 0.02, currency: 'USD' }] }))
  const taskModels = { segment: { on: 'fal', model: 'cloud:fal:sam' } }
  await page.settle(() => store.set({ backend: { ...backend, models: priced }, preferences: { ...preferences, taskModels } }))
  await pointer('pointerdown', 1, 2)
  expect([asked(), page.text()]).toEqual([[], expect.stringContaining('用 falUS$0.02/次')])
})

it('a yes to one platform is none to another that offers the same model', async () => {
  const { page, store, pointer, asked } = await objects(true)
  await page.click('用 fal价格未知')
  const { backend } = store.state
  const moved = {
    models: backend.models.map((m) => ({ ...m, backend: 'rep' })),
    backends: backend.backends.map((b) => (b.id === 'fal' ? { ...b, id: 'rep', name: 'Replicate' } : b)),
  }
  await page.settle(() => store.set({ backend: { ...backend, ...moved } }))
  await pointer('pointerdown', 1, 2)
  expect({ asked: asked(), card: page.text().includes('用 Replicate价格未知') }).toEqual({ asked: [], card: true })
})

it('while a platform selects, the end of the row says so and leads back to this computer', async () => {
  const { page, pointer, asked, stand } = await objects(true)
  await page.click('用 fal价格未知')
  await page.click('运行于：fal，价格未知')
  const list = page.text().includes('本机需下载约 185 MB')
  await page.click('本机需下载约 185 MB')
  await pointer('pointerdown', 1, 2)
  const back = { asked: asked(), card: page.text().includes('首次使用需下载约 185 MB') }
  await stand(true)
  expect({ list, back, then: asked() }).toEqual({ list: true, back: { asked: [], card: true }, then: [[1]] })
})

it('a press without a drag paints a disc as wide as the brush', async () => {
  const { page, pointer, strokes } = brush()
  const diameter = (Number.parseFloat(page.valueOf('笔刷大小数值')) * 4) / 100
  await pointer('pointerdown', 1, 2)
  await pointer('pointerup', 1, 2)
  expect(strokes).toMatchObject([{ from: [2, 2], radius: diameter / 2 }])
})

it('a stroke Escape cancels is rubbed out and never stored', async () => {
  const onMask = vi.fn()
  const { page, restored, pointer } = brush(onMask)
  await pointer('pointerdown', 1, 1)
  await pointer('pointermove', 1, 2)
  await page.settle(() => void cancelGesture())
  await pointer('pointerup', 1, 2)
  expect({ restored, stored: onMask.mock.calls }).toEqual({ restored: ['read 1'], stored: [] })
})

it('a stroke the pointer was taken from leaves no point behind: the next press paints only where it is', async () => {
  const { strokes, pointer } = brush()
  await pointer('pointerdown', 1, 1)
  await pointer('pointermove', 1, 2)
  await pointer('pointercancel', 1, 2)
  await pointer('pointerdown', 2, 3)
  expect(strokes.at(-1)).toMatchObject({ from: [3, 3], to: [3, 3] })
})

it.each([
  ['paints', false, false, '#fff'],
  ['takes away with 减选 on', true, false, '#000'],
  ['rubs out with Alt held', false, true, '#000'],
  ['paints with 减选 on and Alt held, which turns it the other way', true, true, '#fff'],
])('the brush %s', async (_, on, alt, colour) => {
  const { strokes, pointer, erase } = brush()
  await erase(on)
  await pointer('pointerdown', 1, 1, alt)
  expect(strokes.at(-1)?.colour).toBe(colour)
})

it('[ and ] size the brush a step at a time, within its sizes', async () => {
  const { page } = brush()
  const sizes = []
  for (const [by, times] of [
    [-1, 30],
    [1, 1],
    [1, 30],
  ] as const) {
    await page.settle(() => Array.from({ length: times }, () => resizeBrush(by)))
    sizes.push(page.valueOf('笔刷大小数值'))
  }
  expect(sizes).toEqual(['1%', '2%', '25%'])
})

it('a mask step whose tool is put down still shows its mask, faintly, and offers nothing to draw with', () => {
  const mask = `${'b'.repeat(64)}.png`
  const page = mount(masking({ area: mask }).tool(false))
  expect({
    tint: page
      .tagged('img')
      .find((i) => i.class === 'edit-tool mask-tint')
      ?.src?.includes(mask),
    tool: page.tagged('div').some((d) => d.class?.includes('mask-tool')),
  }).toEqual({ tint: true, tool: false })
})
