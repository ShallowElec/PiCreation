import type { Contribution, Session } from '@picreation/kernel/shared/api'
import { IMAGE } from '@picreation/kernel/shared/image'
import type { Step } from '@picreation/kernel/shared/steps'
import { createElement, Fragment } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { runSteps } from '../actions'
import { api } from '../bridge'
import { commandsOf, mount } from '../fakeDom'
import { Store } from '../store'
import * as toasts from '../toast'
import { EditBar, EditTool } from './EditLayer'
import { cancelGesture } from './gesture'
import { MaskPanel, MaskTool, mergeObject, polygonMask, resizeBrush } from './MaskTool'

// The page in a browser, which has no shell: the page's modules read the window and location at import. React checks
// the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
vi.mock(import('../unsaved'), async (original) => (await import('../fakeUnsaved')).forgetful(await original()))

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

const picture = `${'a'.repeat(64)}.png`
const mask = `${'b'.repeat(64)}.png`

/**
 * A page on picture `p` with step `s`, which takes a mask and a count, whose masks are in the project once `upload`
 * says so; `doc` is the project with the step set to other settings, or without it.
 */
function masking() {
  const step = { id: 's', on: true, kind: 'test.steps:x', version: 1, settings: { area: null, count: 1 } } as Step
  const doc = (settings?: Step['settings']) => ({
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
          steps: settings ? [{ ...step, settings }] : [],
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
  const upload = Promise.withResolvers<string>()
  vi.spyOn(api, 'storePicture').mockReturnValue(upload.promise)
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: null })
  return { store, step, doc, upload, execute }
}

/** Paints one stroke on the picture of `masking`. */
async function stroke(store: Store) {
  const frame = { asset: picture, width: 4, height: 4 }
  const page = mount(createElement(EditTool, { store, id: 'p', step: 's', rect: { x: 0, y: 0, w: 4, h: 4 }, frame, inHand: true }))
  await page.fire('pointerdown', 'mask-tool', { button: 0, buttons: 1, pointerId: 1 })
  await page.fire('pointerup', 'mask-tool', { button: 0, pointerId: 1 })
  return page
}

it.each([
  ['a brush stroke’s mask', stroke],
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
  const { store, step, doc, upload, execute } = masking()
  const page = await start(store)
  // The kernel's word of another change to the step, made while the mask was on its way to the project.
  await page.settle(() => store.set({ doc: doc({ area: null, count: 4 }) }))
  await page.settle(() => upload.resolve(mask))
  expect(commandsOf(execute)).toEqual([
    { command: 'image.setSteps', args: { id: 'p', steps: [{ ...step, settings: { area: mask, count: 4 } }] } },
  ])
})

it('a mask that arrives once someone else removed its step does not bring the step back, and the page says so', async () => {
  const says = vi.spyOn(toasts, 'toast')
  const { store, doc, upload, execute } = masking()
  const page = await stroke(store)
  await page.settle(() => store.set({ doc: doc() }))
  await page.settle(() => upload.resolve(mask))
  expect([execute.mock.calls, says.mock.calls]).toEqual([[], [['步骤已删除，未保存的改动已丢弃']]])
})

it.each<[string, (upload: PromiseWithResolvers<string>) => void, string[]]>([
  ['after the mask is in the step', (upload) => upload.resolve(mask), ['setSteps', 'runSteps']],
  ['not at all when the mask cannot be stored', (upload) => upload.reject(new Error('磁盘已满')), []],
])('steps asked to run while a mask is on its way run %s', async (_, end, done) => {
  const { store, upload, execute } = masking()
  const order: string[] = []
  execute.mockImplementation(async () => (order.push('setSteps'), { ok: true, rev: 0, result: null }))
  vi.spyOn(api, 'runSteps').mockImplementation(async () => void order.push('runSteps'))
  const page = await stroke(store)
  const running = runSteps(store, 'p')
  await page.settle()
  expect(order).toEqual([])
  await page.settle(() => end(upload))
  await running
  expect(order).toEqual(done)
})

it('a mask whose upload is never answered is waited for only until the next stroke, whose mask the steps run with', async () => {
  const { store, step, upload, execute } = masking()
  execute.mockResolvedValue({ ok: true, rev: 0, result: null })
  const says = vi.spyOn(toasts, 'toast')
  const ran = vi.spyOn(api, 'runSteps').mockResolvedValue(undefined)
  vi.mocked(api.storePicture).mockImplementationOnce(
    (_, over) => new Promise((_, reject) => over.addEventListener('abort', () => reject(over.reason as Error))),
  )
  const page = await stroke(store)
  await page.fire('pointerdown', 'mask-tool', { button: 0, buttons: 1, pointerId: 1 })
  await page.fire('pointerup', 'mask-tool', { button: 0, pointerId: 1 })
  await page.settle(() => upload.resolve(mask))
  await runSteps(store, 'p')
  expect(commandsOf(execute)).toEqual([
    { command: 'image.setSteps', args: { id: 'p', steps: [{ ...step, settings: { area: mask, count: 1 } }] } },
  ])
  expect([ran.mock.calls.length, says.mock.calls]).toEqual([1, []])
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
  vi.spyOn(api, 'storePicture').mockResolvedValue(`${'c'.repeat(64)}.png`)
  const panel = createElement(MaskPanel, {
    description: undefined,
    mask: null,
    input: null,
    cannotSelect: undefined,
    inHand: true,
    onMode: none,
    onChange: none,
  })
  const tool = createElement(MaskTool, { style: {}, width: 4, height: 4, source: 'a', mask: null, onMask })
  page.show(createElement(Fragment, null, panel, tool))
  const pointer = (type: string, id: number, at: number, altKey = false) =>
    page.fire(type, 'mask-tool', { button: 0, buttons: 1, pointerId: id, clientX: at, clientY: at, altKey })
  /** Turns the panel's 擦除 to `on`, whatever an earlier test left it at. */
  const erase = async (on: boolean) => {
    const pressed = String(page.tagged('button').find((b) => b['aria-label'] === '擦除')?.['aria-pressed']) === 'true'
    if (pressed !== on) await page.click('擦除')
  }
  return { page, strokes, restored, pointer, erase }
}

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
  ['rubs out with 擦除 on', true, false, '#000'],
  ['rubs out with Alt held', false, true, '#000'],
  ['paints with 擦除 on and Alt held, which turns it the other way', true, true, '#fff'],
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
  const step = { id: 's', on: true, kind: 'test.steps:x', version: 1, settings: { area: mask } }
  const picture = { asset: `${'a'.repeat(64)}.png`, width: 4, height: 4 }
  const params = { name: 'p', recipe: null, results: [picture], current: 0, size: 260, steps: [step] }
  const document = { nodes: { p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} }
  const session = { document, rev: 0, runs: [], backend: { models: [], backends: [] } }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const data = { name: 'x', hue: 0, version: 1, media: ['image'], needs: [], defaults: {}, settings: { area: { type: 'mask', title: '' } } }
  const kind = { kind: 'editSteps', plugin: 'test.steps', id: 'x', enabled: true, data }
  store.set({ contributions: { entries: [kind as unknown as Contribution] } })
  const rect = { x: 0, y: 0, w: 4, h: 4 }
  const page = mount(createElement(EditTool, { store, id: 'p', step: 's', rect, frame: picture, inHand: false }))
  expect({
    tint: page
      .tagged('img')
      .find((i) => i.class === 'edit-tool mask-tint')
      ?.src?.includes(mask),
    tool: page.tagged('div').some((d) => d.class?.includes('mask-tool')),
  }).toEqual({ tint: true, tool: false })
})
