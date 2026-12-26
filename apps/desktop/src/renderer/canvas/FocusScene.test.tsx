import type { ProjectDocument } from '@picreation/core'
import type { Session } from '@picreation/kernel/shared/api'
import { IMAGE, readImage, type ImageParams } from '@picreation/kernel/shared/image'
import { expect, it, onTestFinished, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { depthPoint } from './camera'
import { editFrame } from './EditLayer'
import type { FocusCard, FocusCards } from './focus'
import { FocusScene, focusKeysOf, useFocusView, type FocusView } from './FocusScene'
import { keyHandlers } from './useCanvasKeys'
import { View } from './view'

// The page's modules read the window and location at import. React checks the window for a focused iframe on each
// commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  // Every file the view asks for is decoded as soon as it is asked for.
  vi.stubGlobal(
    'Image',
    class {
      src = ''
      decode() {
        return Promise.resolve()
      }
    },
  )
})

const asset = (n: number) => `${String(n).padStart(64, '0')}.png`
/** A document holding picture `p` with `results` results, `current` the one it shows, and edit steps `steps`. */
const docOf = (results: number, current: number, steps: string[] = []) =>
  ({
    nodes: {
      p: {
        id: 'p',
        type: IMAGE,
        position: { x: 0, y: 0 },
        params: {
          name: '灯塔',
          recipe: null,
          results: Array.from({ length: results }, (_, i) => ({ asset: asset(i), width: 4, height: 3 })),
          current,
          size: 420,
          steps: steps.map((step) => ({ id: step, on: true, kind: 'test.edit:crop', version: 1, settings: {} })),
        },
      },
    },
    edges: {},
  }) as unknown as ProjectDocument
/** Where picture `p` is on the canvas. */
const rect = { x: 0, y: 0, w: 420, h: 315 }

/**
 * Picture `p` of `doc` in its 3D view, looked at as step `look` made it, with the card `pick` finds chosen, if any; the
 * view as it is after each render.
 */
async function focused(doc: ProjectDocument, pick?: (cards: FocusCards) => FocusCard | undefined, look: string | null = null) {
  const store = new Store(
    {
      runs: [],
      preferences: {},
      contributions: { entries: [] },
      downloads: { downloads: [] },
      principal: { scopes: ['view', 'edit', 'run'] },
    } as unknown as Session,
    { state: 'idle' },
  )
  const view = new View()
  view.setViewport({ w: 1600, h: 1000 })
  let focus: FocusView | null = null
  function Probe({ doc, open = true }: { doc: ProjectDocument; open?: boolean }) {
    focus = useFocusView({ store, view, doc, id: 'p', rect, look, panel: true, open })
    return null
  }
  const shown = (): FocusView => {
    if (!focus) throw new Error('no focus view')
    return focus
  }
  const page = mount(<Probe doc={doc} />)
  if (pick) await page.settle(() => shown().choose(pick(shown().cards) ?? null))
  const show = (next: ProjectDocument, open = true) => page.show(<Probe doc={next} open={open} />)
  return { store, shown, show, settle: page.settle }
}

/** `docOf(4, 3)` with its result `n` deleted. */
const without = (n: number) => {
  const doc = docOf(4, 2)
  const p = doc.nodes.p!.params as { results: object[] }
  p.results.splice(n, 1)
  return doc
}

it.each([
  ['made current, is chosen no more', docOf(4, 1), null],
  ['still chosen when a new result arrives', docOf(5, 4), 1],
  ['deleted by someone else, gives way to the picture, not to the result now in its place', without(1), null],
  ['still chosen when one before it is deleted', without(0), 0],
])('an older result chosen in the 3D view, %s', async (_, after, chosen) => {
  // Behind the picture stand results 2, 1 and 0, newest first.
  const { shown, show } = await focused(docOf(4, 3), ({ older }) => older[1])
  show(after)
  const card = shown().chosen
  expect(card?.kind === 'result' ? card.nth - 1 : null).toBe(chosen)
})

it('the 3D view left and opened again opens on the picture, with no card chosen', async () => {
  const doc = docOf(4, 3)
  const { shown, show } = await focused(doc, ({ older }) => older[0])
  show(doc, false)
  show(doc, true)
  expect(shown().chosen).toBeNull()
})

/** Picture `p`, whose step `crop` has run twice, its first result standing behind the one in use, with `ref` its reference. */
function twiceCropped() {
  const doc = docOf(4, 3, ['crop'])
  const made = { input: asset(3), step: { kind: 'test.edit:crop', version: 1, settings: {} } }
  const [older, used] = [11, 12].map((n) => ({ asset: asset(n), width: 4, height: 3, made }))
  Object.assign(doc.nodes.p!.params, { outputs: { crop: { ...used, variants: [used, older] } } })
  Object.assign(doc.nodes, { ref: { ...docOf(1, 0).nodes.p, id: 'ref' } })
  Object.assign(doc.edges, { e: { id: 'e', from: { node: 'ref', port: 'out' }, to: { node: 'p', port: 'reference' } } })
  return doc
}

/** The page's keys over 3D view `focus`, with `more` of what they work on. */
const keysOf = (store: Store, focus: FocusView, mayEdit = true, { openInput = () => undefined, ...more }: Record<string, unknown> = {}) =>
  keyHandlers({
    store,
    scene: {},
    focus: focusKeysOf(store, focus, mayEdit, openInput as () => void),
    ...more,
  } as unknown as Parameters<typeof keyHandlers>[0])

const chooseFirst = [{ command: 'image.setCurrent', args: { id: 'p', index: 2 } }]
it.each<[string, (cards: FocusCards) => FocusCard | undefined, object[], boolean?]>([
  ['an older result of 原图 puts it in use', ({ older }) => older.find((c) => c.step === null), chooseFirst],
  [
    'an older result of the step looked at puts it in use',
    ({ older }) => older[0],
    [{ command: 'image.chooseVariant', args: { id: 'p', step: 'crop', asset: asset(11) } }],
  ],
  ['an older result, on a page that may only look, does nothing', ({ older }) => older[0], [], false],
])('in the 3D view, Enter on %s', async (_, pick, commands, mayEdit = true) => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  const { store, shown } = await focused(twiceCropped(), pick, 'crop')
  keysOf(store, shown(), mayEdit).handlers.focusUse({} as KeyboardEvent)
  expect(execute.mock.calls.map(([sent]) => sent)).toEqual(commands)
})

it('in the 3D view, the digits choose the inputs, then the older results from the nearest, and the same one again puts it down', async () => {
  const { store, shown, settle } = await focused(twiceCropped(), undefined, 'crop')
  const { inputs, older } = shown().cards
  const press = async (n: number) => {
    await settle(() => void keysOf(store, shown()).handlers.focusCard({ code: `Digit${n}` } as KeyboardEvent))
    return shown().chosen
  }
  expect(await press(1)).toBe(inputs[0])
  expect(await press(2)).toBe(older[0])
  expect(await press(9)).toBe(older[0])
  expect(await press(2)).toBeNull()
})

it('in the 3D view, Enter on an input goes to it', async () => {
  const { store, shown } = await focused(twiceCropped(), ({ inputs }) => inputs[0])
  const openInput = vi.fn()
  keysOf(store, shown(), true, { openInput }).handlers.focusUse({} as KeyboardEvent)
  expect(openInput.mock.calls).toEqual([['ref']])
})

it('in the 3D view, Escape first puts down the card chosen, then puts the page’s tool away', async () => {
  const { store, shown, settle } = await focused(docOf(4, 3), ({ older }) => older[0])
  const putAway = vi.fn(() => true)
  const escape = () => settle(() => void keysOf(store, shown(), true, { page: { do: { putAway } } }).dropTool())
  await escape()
  const first = { chosen: shown().chosen, away: putAway.mock.calls.length }
  await escape()
  expect({ first, away: putAway.mock.calls.length }).toEqual({ first: { chosen: null, away: 0 }, away: 1 })
})

/**
 * Picture `p` of `doc` drawn in its 3D view, looked at as step `look` made it, on a page whose session also has
 * `session`; `lookAt` another state, and `change` the picture.
 */
function scene(doc: ProjectDocument, look: string | null = null, session: Partial<Session> = {}) {
  const store = new Store(
    {
      document: doc,
      rev: 0,
      runs: [],
      preferences: {},
      plugins: { plugins: [] },
      contributions: { entries: [] },
      downloads: { downloads: [] },
      principal: { scopes: ['view', 'edit', 'run'] },
      backend: { models: [], backends: [], runsOn: {} },
      ...session,
    } as unknown as Session,
    { state: 'idle' },
  )
  const view = new View()
  view.setViewport({ w: 1600, h: 1000 })
  const openInput = vi.fn()
  function Scene({ doc, look }: { doc: ProjectDocument; look: string | null }) {
    const focus = useFocusView({ store, view, doc, id: 'p', rect, look, panel: true, open: true })
    if (!focus) throw new Error('no focus view')
    const shown = editFrame(readImage(doc.nodes.p)!, { step: look, held: false, inHand: false }, new Map(), new Map())
    return (
      <FocusScene
        store={store}
        doc={doc}
        focus={focus}
        shown={shown}
        run={undefined}
        open
        leaving={false}
        kinds={new Map()}
        review={() => undefined}
        openInput={openInput}
      />
    )
  }
  let now = { doc, look }
  const page = mount(<Scene {...now} />)
  const show = (next: Partial<typeof now>) => {
    now = { ...now, ...next }
    return page.settle(() => page.show(<Scene {...now} />))
  }
  return {
    ...page,
    openInput,
    lookAt: (look: string | null) => show({ look }),
    change: (edit: (p: ImageParams) => void) => {
      const next = structuredClone(now.doc)
      edit(next.nodes.p!.params as ImageParams)
      return show({ doc: next })
    },
  }
}

it.each([
  ['a little of the nearest older result', 'result', 0.07],
  ['more of the card for the rest, behind the eight drawn', 'more', 0.3],
])('in the 3D view the page’s background covers %s', (_, card, covered) => {
  expect(Number(scene(docOf(10, 9)).styleOf(card)?.['--faded'])).toBeCloseTo(covered)
})

it('the card for the older results not drawn counts them, by +1 on the corner of it that shows and 还有 1 张 to who points at it', () => {
  const page = scene(docOf(10, 9))
  const more = page.tagged('button').find((b) => b.class?.includes('more'))
  expect({ shown: page.text().includes('+1'), name: more?.['aria-label'], tip: more?.['data-tip'] }).toEqual({
    shown: true,
    name: '还有 1 张',
    tip: '还有 1 张',
  })
})

it('a card a plugin adds stands in the 3D view with its title', () => {
  const notes = { plugin: 'test.notes', kind: 'depthCards', id: 'notes', enabled: true, data: { title: '便签' } }
  const page = scene(docOf(1, 0), null, { contributions: { entries: [notes] }, plugins: { plugins: [] } } as unknown as Partial<Session>)
  expect(page.tagged('div').some((d) => d['aria-label'] === '便签')).toBe(true)
})

it.each([
  ['an older result of 原图', null, '第 3 张', { command: 'image.setCurrent', args: { id: 'p', index: 2 } }],
  [
    'an older result of a step',
    'crop',
    '缺少插件 第 1 张',
    { command: 'image.chooseVariant', args: { id: 'p', step: 'crop', asset: asset(11) } },
  ],
])('设为当前 on %s chosen in the 3D view puts it in use', async (_, look, card, command) => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  const page = scene(twiceCropped(), look)
  await page.fire('click', card)
  await page.click('设为当前')
  expect(execute.mock.calls.map(([sent]) => sent)).toEqual([command])
})

it('a double-click on an input in the 3D view goes to it', async () => {
  const page = scene(twiceCropped())
  await page.fire('dblclick', '参考：灯塔')
  expect(page.openInput.mock.calls).toEqual([['ref']])
})

it('a viewer can tell which result is being previewed but cannot make it current', async () => {
  const page = scene(docOf(2, 1), null, { principal: { scopes: ['view'] } } as unknown as Partial<Session>)
  await page.fire('click', '第 1 张')
  expect({ chosen: chosenOn(page), offered: page.text().includes('设为当前') }).toEqual({ chosen: '第 1 张', offered: false })
  expect(page.text()).toMatch(/预览\s*第 1 张/)
  await page.fire('click', '当前：灯塔')
  expect(page.text()).not.toContain('预览')
})

it('the count of the older results not drawn shows at its own size on screen, however far back in 3D its card stands', () => {
  const page = scene(docOf(10, 9))
  const camera = { x: 0, y: 0, z: 1 / Number(page.styleOf('focus-scene')?.['--control']) }
  const z = Number(/(-?[\d.]+)px\)$/.exec(String(page.styleOf('more')?.transform))?.[1])
  const at = (x: number) => depthPoint(camera, { x, y: 0, z }, { w: 1600, h: 1000 }).x
  expect(Number(page.styleOf('focus-rest')?.zoom) * (at(1) - at(0))).toBeCloseTo(1)
})

/**
 * Picture `p` with a reference and an older result in its 3D view, looked at as step `look` made it: made square, cropped
 * to the 4:3 it is on the canvas, then upscaled.
 */
function reshaped(look: string | null = 'upscale', change: (p: ImageParams) => void = () => undefined) {
  const call = (name: string) => ({ kind: `test.edit:${name}`, version: 1, settings: {} })
  const output = (n: number, from: number, name: string) => ({
    asset: asset(n),
    width: 4,
    height: 3,
    made: { input: asset(from), step: call(name) },
  })
  const doc = docOf(2, 1)
  Object.assign(doc.nodes.p!.params, {
    results: [
      { asset: asset(3), width: 4, height: 3 },
      { asset: asset(0), width: 4, height: 4 },
    ],
    steps: ['crop', 'upscale'].map((name) => ({ id: name, on: true, ...call(name) })),
    outputs: { crop: output(1, 0, 'crop'), upscale: output(2, 1, 'upscale') },
  })
  change(doc.nodes.p!.params as ImageParams)
  Object.assign(doc.nodes, { ref: { ...docOf(1, 0).nodes.p, id: 'ref' } })
  Object.assign(doc.edges, { e: { id: 'e', from: { node: 'ref', port: 'out' }, to: { node: 'p', port: 'reference' } } })
  return scene(doc, look)
}

/** What the big picture of `page` shows: its file and its box, and where the reference's wire into it ends. */
function large(page: ReturnType<typeof scene>) {
  const { transform, width, height } = page.styleOf('main')!
  const [x, y] = String(transform).match(/-?[\d.]+(?=px)/g)!
  return {
    file: page.tagged('img')[0]?.src?.replace('assets/', ''),
    box: [x, y, parseFloat(String(width)), parseFloat(String(height))].map((n) => Math.round(Number(n))),
    wire: Math.round(Number(page.tagged('path')[0]?.d?.split(' ').at(-2))),
  }
}

it.each<[string, string | null, { file: string; box: number[] }]>([
  [
    '原图 as made, a square of the area and about the middle of the 4:3 one on the canvas',
    null,
    { file: asset(0), box: [28, -24, 364, 364] },
  ],
  ['a step as what that step made', 'crop', { file: asset(1), box: [0, 0, 420, 315] }],
])('the 3D view shows %s', (_, look, shown) => {
  // The wire ends at the picture's left edge, whatever its shape.
  expect(large(reshaped(look))).toEqual({ ...shown, wire: shown.box[0] })
})

/** Keeps `file` from being decoded until what it returns is called; every other file still is as soon as it is asked for. */
function holdBack(file: string) {
  let decoded: () => void = () => undefined
  const decoding = new Promise<void>((done) => (decoded = done))
  const decode = vi.spyOn(Image.prototype as HTMLImageElement, 'decode').mockImplementation(function (this: HTMLImageElement) {
    return this.src.includes(file) ? decoding : Promise.resolve()
  })
  onTestFinished(() => decode.mockRestore())
  return decoded
}

it('a state looked at in the 3D view shows only once its file is decoded, the one before keeping its shape until then', async () => {
  const page = reshaped()
  const before = large(page)
  const decoded = holdBack(asset(0))
  await page.lookAt(null)
  const loading = large(page)
  await page.settle(decoded)
  expect({ loading, loaded: large(page).file }).toEqual({ loading: before, loaded: asset(0) })
})

/** The name of the card chosen on `page`, the picture's own while none is. */
const chosenOn = (page: ReturnType<typeof scene>) => page.tagged('div').find((d) => String(d['aria-pressed']) === 'true')?.['aria-label']

it('a click on the picture puts down the card chosen in the 3D view', async () => {
  const page = reshaped()
  await page.fire('click', '第 1 张')
  const before = chosenOn(page)
  await page.fire('click', '当前：灯塔')
  expect([before, chosenOn(page)]).toEqual(['第 1 张', '当前：灯塔'])
})

it('a clip in the 3D view stands still while an older result is chosen beside it', async () => {
  const page = reshaped(null, (p) => {
    for (const clip of p.results) clip.kind = 'video'
  })
  const pause = vi.fn()
  await page.fire('loadedmetadata', '灯塔', {}, { pause })
  await page.fire('click', '第 1 段')
  expect(pause).toHaveBeenCalledTimes(1)
})
