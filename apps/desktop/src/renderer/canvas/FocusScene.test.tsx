import type { ProjectDocument } from '@picreation/core'
import type { Session } from '@picreation/kernel/shared/api'
import { defaultRecipe, IMAGE, type ImageParams } from '@picreation/kernel/shared/image'
import type { StepCheck } from '@picreation/kernel/shared/steps'
import { expect, it, onTestFinished, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { Store } from '../store'
import * as toasts from '../toast'
import { ASK_TO_EDIT, ORDERS_AGAIN } from '../ui/labels'
import { depthPoint, type Camera } from './camera'
import type { FocusChoice } from './focus'
import type { CardActions } from './CardControls'
import { FocusBar, FocusScene, focusKeysOf, useFocusView, type FocusView } from './FocusScene'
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

/** Picture `p` of `doc` in its focus view, with `choice` chosen, if any; the view as it is after each render. */
async function focused(doc: ProjectDocument, choice?: FocusChoice) {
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
  function Probe({ doc, open = true, editing = null }: { doc: ProjectDocument; open?: boolean; editing?: { step: string | null } | null }) {
    focus = useFocusView({ store, view, doc, id: 'p', rect, inspector: true, open, editing })
    return null
  }
  const shown = (): FocusView => {
    if (!focus) throw new Error('no focus view')
    return focus
  }
  const page = mount(<Probe doc={doc} />)
  if (choice) await page.settle(() => shown().choose(choice))
  const show = (next: ProjectDocument, open = true, editing: { step: string | null } | null = null) =>
    page.show(<Probe doc={next} open={open} editing={editing} />)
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
])('an older result chosen in a focus view, %s', async (_, after, chosen) => {
  // 历史 holds results 2, 1 and 0, newest first: its second card is the second result.
  const { shown, show } = await focused(docOf(4, 3), { group: 1, card: 1 })
  show(after)
  const { choice, groups } = shown()
  const card = choice && groups[choice.group]?.cards[choice.card]
  expect(card && card.kind === 'result' ? card.index : null).toBe(chosen)
})

it.each<[string, FocusChoice, string | null, boolean, FocusChoice | null]>([
  ['the step the editor was on', { group: 2, card: 1 }, 's2', true, { group: 2, card: 2 }],
  ['the picture as it is now, not 原图 chosen before, when the editor was on no step', { group: 2, card: 0 }, null, true, null],
  ['the step the editor was on, though Esc came as the view still flattened', { group: 2, card: 0 }, 's2', false, { group: 2, card: 2 }],
])('a focus view keeps what it shows on its way into the editor, and comes back on %s', async (_, before, step, there, after) => {
  const doc = docOf(1, 0, ['s1', 's2'])
  const { shown, show } = await focused(doc, before)
  show(doc, true, { step })
  const into = shown().choice
  if (there) show(doc, false, { step })
  show(doc, true)
  expect({ into, back: shown().choice }).toEqual({ into: before, back: after })
})

it.each([
  ['left', null],
  ['left from the editor it had flattened into', { step: 's1' }],
])('a focus view %s and opened again opens on the picture, with no card chosen', async (_, editing) => {
  const doc = docOf(4, 3, ['s1'])
  const { shown, show } = await focused(doc, { group: 1, card: 0 })
  show(doc, false, editing)
  show(doc, false)
  show(doc, true)
  expect(shown().choice).toBeNull()
})

it.each<[string, FocusChoice, object[], string[][], boolean?, string[]?]>([
  [
    'an older result chosen makes it the current one',
    { group: 1, card: 2 },
    [{ command: 'image.setCurrent', args: { id: 'p', index: 0 } }],
    [],
  ],
  ['a step chosen opens it in the editor', { group: 2, card: 2 }, [], [['p', 's2']]],
  ['原图 chosen does nothing', { group: 2, card: 0 }, [], []],
  ['a step chosen, on a page that may only look, says to ask the owner', { group: 2, card: 2 }, [], [], false, [ASK_TO_EDIT]],
])('in a focus view, Enter on %s', async (_, choice, commands, edited, mayEdit = true, said = []) => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  const notices = vi.spyOn(toasts, 'toast')
  const { store, shown } = await focused(docOf(4, 3, ['s1', 's2']), choice)
  const edit = vi.fn()
  const { handlers } = keyHandlers({
    store,
    scene: {},
    focus: focusKeysOf(shown(), { mayEdit, edit, open: undefined }),
  } as unknown as Parameters<typeof keyHandlers>[0])
  handlers.focusUse({ preventDefault: () => undefined } as unknown as KeyboardEvent)
  expect({
    commands: execute.mock.calls.map(([sent]) => sent),
    edited: edit.mock.calls,
    said: notices.mock.calls.map(([text]) => text),
  }).toEqual({ commands, edited, said })
})

it.each<[string, string, ProjectDocument, FocusChoice | null, number, string[], boolean?]>([
  ['2 chooses 历史’s first card', 'Digit2', docOf(3, 2), { group: 1, card: 0 }, 0, []],
  ['3 on an empty 编辑 opens the editor, as its button does', 'Digit3', docOf(1, 0), null, 1, []],
  ['2 on an empty 历史 says why, as its button’s tip does', 'Digit2', docOf(1, 0), null, 0, ['暂无历史：再生成一次']],
  ['3 on an empty 编辑, on a page that may only look, says to ask the owner', 'Digit3', docOf(1, 0), null, 0, [ASK_TO_EDIT], false],
])(
  'in a focus view, the key on a group’s button does what the button does: %s',
  async (_, code, doc, chosen, opened, said, mayEdit = true) => {
    const notices = vi.spyOn(toasts, 'toast')
    const { store, shown, settle } = await focused(doc)
    const open = vi.fn()
    const { handlers } = keyHandlers({
      store,
      scene: {},
      focus: focusKeysOf(shown(), { mayEdit, edit: vi.fn(), open }),
    } as unknown as Parameters<typeof keyHandlers>[0])
    await settle(() => handlers.layer({ code, preventDefault: () => undefined } as unknown as KeyboardEvent))
    expect({ chosen: shown().choice, opened: open.mock.calls.length, said: notices.mock.calls.map(([text]) => text) }).toEqual({
      chosen,
      opened,
      said,
    })
  },
)

it('a card chosen in a focus view gives way to the picture as a run asks for the picture’s prompt', async () => {
  const { store, shown, settle } = await focused(docOf(4, 3), { group: 1, card: 0 })
  const chosen = shown().choice
  await settle(() => store.set({ writePrompt: 'p' }))
  expect({ chosen, now: shown().choice }).toEqual({ chosen: { group: 1, card: 0 }, now: null })
})

/**
 * Picture `p` of `doc` drawn in its focus view, on a page whose session also has `session`, its cards doing `actions`; the
 * view; and `change`, which shows the document with the picture changed.
 */
function scene(doc: ProjectDocument, session: Partial<Session> = {}, actions = {} as CardActions) {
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
      ...session,
    } as unknown as Session,
    { state: 'idle' },
  )
  const view = new View()
  view.setViewport({ w: 1600, h: 1000 })
  function Scene({ doc }: { doc: ProjectDocument }) {
    const focus = useFocusView({ store, view, doc, id: 'p', rect, inspector: true, open: true, editing: null })
    if (!focus) throw new Error('no focus view')
    const none = () => undefined
    return (
      <FocusScene
        store={store}
        doc={doc}
        focus={focus}
        open
        leaving={false}
        kinds={new Map()}
        more={none}
        actions={actions}
        also={undefined}
      />
    )
  }
  const page = mount(<Scene doc={doc} />)
  const change = (edit: (p: ImageParams) => void) => {
    const next = structuredClone(doc)
    edit(next.nodes.p!.params as ImageParams)
    return page.settle(() => page.show(<Scene doc={next} />))
  }
  return { ...page, view, change }
}

it.each([
  ['with a result names it 当前', 1, true],
  ['with none yet, as after its first run failed, names nothing 当前', 0, false],
])('a picture in its focus view %s', (_, results, current) => {
  expect(scene(docOf(results, 0)).text().includes('当前')).toBe(current)
})

it.each([
  ['in 3D, where the page’s background covers a little of the nearest older result', 'result', true, 0.07],
  ['in 3D, where it covers more of the card for the rest, behind the eight drawn', 'more', true, 0.3],
  ['flat, where it covers none of the row of them', 'result', false, 0],
  ['flat, where it does not cover the card for the rest', 'more', false, 0],
])('a picture in its focus view, %s', (_, card, depthView, covered) => {
  const page = scene(docOf(10, 9), { preferences: { depthView } as Session['preferences'] })
  expect(Number(page.styleOf(card)?.['--faded'] ?? 0)).toBeCloseTo(covered)
})

it.each([
  ['in 3D, where only a corner of it shows, by +1 there, and 还有 1 张 to who points at it or hears it', true, '+1', '还有 1 张'],
  ['flat, by 还有 1 张', false, '还有 1 张', undefined],
])('the card for the older results not drawn in a focus view counts them, %s', (_, depthView, shows, said) => {
  const page = scene(docOf(10, 9), { preferences: { depthView } as Session['preferences'] })
  const more = page.tagged('button').find((b) => b.class?.includes('more'))
  expect({ shown: page.text().includes(shows), name: more?.['aria-label'], tip: more?.['data-tip'] }).toEqual({
    shown: true,
    name: said,
    tip: said,
  })
})

it('the count of the older results not drawn shows at its own size on screen, however far back in 3D its card stands', () => {
  const page = scene(docOf(10, 9), { preferences: { depthView: true } as Session['preferences'] })
  const camera = { x: 0, y: 0, z: 1 / Number(page.styleOf('focus-scene')?.['--control']) }
  const z = Number(/(-?[\d.]+)px\)$/.exec(String(page.styleOf('more')?.transform))?.[1])
  const at = (x: number) => depthPoint(camera, { x, y: 0, z }, { w: 1600, h: 1000 }).x
  expect(Number(page.styleOf('focus-rest')?.zoom) * (at(1) - at(0))).toBeCloseTo(1)
})

const NO_BACKEND = { models: [], backends: [], runsOn: {} } as unknown as Session['backend']

/**
 * Picture `p` with a reference and an older result in its focus view, on a page whose session also has `session`: made
 * square with seed 7, cropped to the 4:3 it is on the canvas, then upscaled; its third step, 抠图's, has not run. `change`
 * makes it another picture first.
 */
function reshaped(session: Partial<Session> = {}, change: (p: ImageParams) => void = () => undefined) {
  vi.spyOn(api, 'checkSteps').mockResolvedValue([])
  const recipe = defaultRecipe(
    { model: 'm', tier: '', width: 512, height: 512, count: 1 },
    { models: [], samplers: [], schedulers: [], capabilities: [], controls: [] },
  )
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
      { asset: asset(0), width: 4, height: 4, made: { recipe, inputs: [], seed: 7 } },
    ],
    steps: ['crop', 'upscale', 'cutout'].map((name) => ({ id: name, on: true, ...call(name) })),
    outputs: { crop: output(1, 0, 'crop'), upscale: output(2, 1, 'upscale') },
  })
  change(doc.nodes.p!.params as ImageParams)
  Object.assign(doc.nodes, { ref: { ...docOf(1, 0).nodes.p, id: 'ref' } })
  Object.assign(doc.edges, { e: { id: 'e', from: { node: 'ref', port: 'out' }, to: { node: 'p', port: 'reference' } } })
  return scene(doc, { backend: NO_BACKEND, ...session })
}

/** What the big picture of `page` shows: its file, its tab and its box, and where the reference's wire into it ends. */
function large(page: ReturnType<typeof scene>) {
  const { transform, width, height } = page.styleOf('main')!
  const [x, y] = String(transform).match(/-?[\d.]+(?=px)/g)!
  return {
    file: page.tagged('img')[0]?.src?.replace('assets/', ''),
    // Its own words come first on the page, before the reference's.
    tab: page.text().split('参考')[0],
    box: [x, y, parseFloat(String(width)), parseFloat(String(height))].map((n) => Math.round(Number(n))),
    wire: Math.round(Number(page.tagged('path')[0]?.d?.split(' ').at(-2))),
  }
}

it.each<[string, string[], { file: string; tab: unknown; box: number[] }, Partial<Session>?, ((p: ImageParams) => void)?]>([
  [
    '原图 chosen shows the picture as made, a square of the area and about the middle of the 4:3 one it is now',
    ['原图'],
    { file: asset(0), tab: '原图种子 7', box: [28, -24, 364, 364] },
  ],
  ['a step chosen shows what that step made', ['test.edit:crop'], { file: asset(1), tab: 'test.edit:crop', box: [0, 0, 420, 315] }],
  [
    'a step not run yet, chosen, keeps the picture as it is now, and the tab says so',
    ['test.edit:cutout'],
    { file: asset(2), tab: 'test.edit:cutout未运行', box: [0, 0, 420, 315] },
  ],
  [
    'a click on the picture goes back from 原图 to the picture as it is now',
    ['原图', '当前：灯塔'],
    { file: asset(2), tab: '当前种子 7', box: [0, 0, 420, 315] },
  ],
  [
    'a run that previews over 原图 takes the tab, as 当前 with its own seed',
    ['原图'],
    { file: asset(0), tab: expect.stringMatching(/当前种子 随机$/), box: [28, -24, 364, 364] },
    { runs: [{ node: 'p', kind: 'generate', state: 'running', progress: 0.4, preview: 1 }] } as unknown as Partial<Session>,
  ],
  [
    'a step chosen once the picture’s results are deleted names itself over what it made',
    ['test.edit:crop'],
    { file: asset(1), tab: expect.stringMatching(/^test\.edit:crop/), box: [0, 0, 420, 315] },
    {},
    (p) => (p.results = []),
  ],
])('in a focus view, %s', async (_, clicks, shown, session, change) => {
  const page = reshaped(session, change)
  for (const card of clicks) await page.fire('click', card)
  // The wire ends at the picture's left edge, whatever its shape.
  expect(large(page)).toEqual({ ...shown, wire: shown.box[0] })
})

it('原图 chosen in a focus view shows large only once its file is decoded, the picture before keeping its shape until then', async () => {
  const page = reshaped()
  const before = large(page)
  let decoded: () => void = () => undefined
  vi.spyOn(Image.prototype, 'decode').mockReturnValueOnce(new Promise<void>((done) => (decoded = done)))
  await page.fire('click', '原图')
  const loading = large(page)
  await page.settle(decoded)
  expect({ loading, loaded: large(page).file }).toEqual({ loading: before, loaded: asset(0) })
})

it.each<[string, (page: ReturnType<typeof scene>) => Promise<unknown>]>([
  ['a click on the picture', (page) => page.fire('click', '当前：灯塔')],
  ['the view closing', (page) => page.settle(() => page.view.closeDepth(600))],
])('原图 let go of in a focus view by %s gives way at once to the picture as it is now, decoded all along', async (_, letGo) => {
  const page = reshaped()
  const now = large(page)
  await page.settle(() => page.view.setOpen({ node: 'p', depth: 1 }))
  await page.fire('click', '原图')
  vi.spyOn(Image.prototype, 'decode').mockReturnValueOnce(new Promise<void>(() => undefined))
  await letGo(page)
  expect(large(page)).toEqual(now)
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

it('原图 let go of in a focus view before the picture as it is now is decoded stays large until it is', async () => {
  const page = reshaped()
  const now = large(page)
  const decoded = holdBack(asset(2))
  await page.fire('click', '原图')
  await page.fire('click', '当前：灯塔')
  const loading = large(page).file
  await page.settle(decoded)
  expect({ loading, loaded: large(page) }).toEqual({ loading: asset(0), loaded: now })
})

it('a step let go of in a focus view gives way at once to the picture changed meanwhile, its file before decoded last', async () => {
  const page = reshaped()
  const decoded = holdBack(asset(2))
  await page.fire('click', 'test.edit:crop')
  await page.change((p) => (p.outputs.upscale!.asset = asset(4)))
  await page.settle(decoded)
  vi.spyOn(Image.prototype, 'decode').mockReturnValueOnce(new Promise<void>(() => undefined))
  await page.fire('click', '当前：灯塔')
  expect(large(page).file).toBe(asset(4))
})

/** The name of the card chosen on `page`, the picture's own while none is. */
const chosenOn = (page: ReturnType<typeof scene>) => page.tagged('div').find((d) => String(d['aria-pressed']) === 'true')?.['aria-label']

it.each([
  ['原图', '暂停', 1],
  ['原图', '播放位置', 0],
  ['test.edit:crop', '暂停', 1],
  ['test.edit:crop', '播放位置', 0],
])('in a focus view, %s chosen on a clip stays chosen at a click on its %s, which pauses it %d times', async (card, control, times) => {
  const page = reshaped({}, (p) => {
    for (const clip of [...p.results, ...Object.values(p.outputs)]) clip.kind = 'video'
  })
  await page.fire('click', card)
  const pause = vi.fn()
  await page.fire('loadedmetadata', '灯塔', {}, { pause })
  await page.fire('click', control)
  expect({ chosen: chosenOn(page), paused: pause.mock.calls.length }).toEqual({ chosen: card, paused: times })
})

it.each<[string, string, { file: string; chosen: string }, Camera?]>([
  ['原图 chosen gives way to the picture as it is now', '原图', { file: asset(2), chosen: '当前：灯塔' }],
  ['a step chosen gives way to the picture as it is now', 'test.edit:crop', { file: asset(2), chosen: '当前：灯塔' }],
  ['an older result chosen stays beside the picture', '第 1 张', { file: asset(2), chosen: '第 1 张' }],
  [
    'a step chosen stays in the picture’s place on the way into the editor',
    'test.edit:crop',
    { file: asset(1), chosen: 'test.edit:crop' },
    { x: 0, y: 0, z: 1 },
  ],
])('as a focus view starts to close, before the camera moves, %s', async (_, card, after, editor) => {
  const page = reshaped()
  await page.settle(() => page.view.setOpen({ node: 'p', depth: 1 }))
  await page.fire('click', card)
  // The page runs no frame here, so this is what it shows before the camera's first.
  await page.settle(() => page.view.closeDepth(600, editor))
  const { file, box } = large(page)
  expect({ file, box, chosen: chosenOn(page) }).toEqual({ ...after, box: [0, 0, 420, 315] })
})

it('a clip in its focus view plays on as one of its edit steps is chosen, and stands still as an older result is', async () => {
  vi.spyOn(api, 'checkSteps').mockResolvedValue([])
  const doc = docOf(2, 1, ['s1'])
  const { results } = doc.nodes.p!.params as { results: object[] }
  for (const result of results) Object.assign(result, { kind: 'video' })
  const page = scene(doc, { backend: NO_BACKEND })
  const pause = vi.fn()
  await page.fire('loadedmetadata', '灯塔', {}, { pause })
  await page.fire('click', 'test.edit:crop')
  const withStep = pause.mock.calls.length
  await page.fire('click', '第 1 张')
  expect({ withStep, withOlder: pause.mock.calls.length }).toEqual({ withStep: 0, withOlder: 1 })
})

it('a picture in its focus view whose edit step lost its job waits for that job, and runs no step', async () => {
  vi.spyOn(api, 'checkSteps').mockResolvedValue([])
  const calls: string[] = []
  vi.spyOn(api, 'reconnect').mockImplementation(async (id) => void calls.push(`reconnect ${id}`))
  vi.spyOn(api, 'runSteps').mockImplementation(async (id) => void calls.push(`run ${id}`))
  const page = scene(docOf(1, 0, ['s1']), {
    runs: [{ node: 'p', state: 'failed', kind: 'steps', message: '连接中断', interrupted: true, request: 'r1' }],
    openRequests: [{ id: 'r1', title: '裁剪', node: 'p', kind: 'steps', at: 1, status: 'lost', reconnects: true }],
    backend: { models: [], backends: [], runsOn: {} },
  } as unknown as Partial<Session>)
  await page.settle()
  await page.click('重新连接')
  expect(calls).toEqual(['reconnect r1'])
})

it.each([
  ['may have charged for it', 'unknown', true],
  ['made nothing of it', 'failed', false],
] as const)('重试 of an edit step whose platform %s says whether it is paid for again', async (_, status, warns) => {
  vi.useFakeTimers()
  vi.spyOn(api, 'checkSteps').mockResolvedValue([])
  const page = scene(docOf(1, 0, ['s1']), {
    runs: [{ node: 'p', state: 'failed', kind: 'steps', message: '连接中断', request: 'r1' }],
    openRequests: [{ id: 'r1', title: '裁剪', node: 'p', kind: 'steps', at: 1, status }],
    backend: { models: [], backends: [], runsOn: {} },
  } as unknown as Partial<Session>)
  // Until its check is back, the step may be one that cannot run.
  await page.settle(() => vi.advanceTimersByTime(400))
  vi.useRealTimers()
  const warned = page.tagged('button').some((b) => b['data-tip'] === ORDERS_AGAIN)
  expect({ retry: page.said().includes('重试'), warned }).toEqual({ retry: true, warned: warns })
})

/** Picture `p` in its focus view, whose run of its edit step `s1`, 裁剪, failed, by default on a blocker its check still has. */
async function failedOnCrop(
  actions?: CardActions,
  offers: object = {},
  checks: StepCheck[] = [{ id: 's1', costs: [], blocker: '显存不足', cause: 'refused' }],
) {
  vi.useFakeTimers()
  const call = { kind: 'test.edit:crop', version: 1, settings: {} }
  vi.spyOn(api, 'checkSteps').mockResolvedValue(checks)
  const page = scene(
    docOf(1, 0, ['s1']),
    {
      // With the changes in that the tests before it sent, which a press on edit steps waits for.
      rev: 1,
      runs: [{ node: 'p', state: 'failed', kind: 'steps', message: '显存不足', step: { id: 's1', input: asset(0), call }, ...offers }],
      contributions: { entries: [{ kind: 'editSteps', plugin: 'test.edit', id: 'crop', enabled: true, data: { name: '裁剪' } }] },
      backend: { models: [], backends: [], runsOn: {} },
    } as unknown as Partial<Session>,
    actions,
  )
  await page.settle(() => vi.advanceTimersByTime(400))
  vi.useRealTimers()
  return page
}

it('a picture in its focus view whose edit step failed names that step beside its 失败', async () => {
  const page = await failedOnCrop()
  expect(page.tagged('span').find((s) => s.class === 'focus-reason-why')?.['data-tip']).toBe('「裁剪」不支持：显存不足')
})

it('a picture in its focus view whose edit step still cannot run offers 编辑 on that step in place of 重试', async () => {
  const edit = vi.fn()
  const page = await failedOnCrop({ edit } as unknown as CardActions)
  const retry = page.said().includes('重试')
  await page.click('编辑')
  expect({ retry, edited: edit.mock.calls }).toEqual({ retry: false, edited: [['p', 's1']] })
})

it.each([
  [
    'its retry costs more than was shown offers the paid place for that step alone',
    'retry',
    ['改用 fal · US$0.04'],
    '改用 fal · US$0.04',
    's1',
  ],
  [
    'the engine it waited for did not start offers the paid place for that step alone',
    'instead',
    ['重试', '改用 fal · US$0.04'],
    '改用 fal · US$0.04',
    's1',
  ],
  [
    'the engine it waited for did not start tries the steps again up to the one it was asked for',
    'instead',
    ['重试', '改用 fal · US$0.04'],
    '重试',
    's2',
  ],
])('a picture in its focus view whose step stopped as %s', async (_, field, buttons, press, until) => {
  const runSteps = vi.spyOn(api, 'runSteps').mockResolvedValue(undefined)
  const offer = { to: 'fal', cost: { amount: 0.04, currency: 'USD' }, places: {} }
  const page = await failedOnCrop(undefined, { [field]: offer, until: 's2' }, [{ id: 's1', costs: [] }])
  expect(page.said().filter((b) => b === '重试' || b.startsWith('改用'))).toEqual(buttons)
  await page.click(press)
  await page.settle()
  expect(runSteps.mock.calls.map(([id, last]) => [id, last])).toEqual([['p', until]])
})

it('a step card chosen in a focus view stays chosen as its failure’s 编辑 is clicked over the picture', async () => {
  const page = await failedOnCrop({ edit: vi.fn() } as unknown as CardActions)
  // The step's card is named by its kind, as the scene is given no names for kinds.
  const pressed = (name: string) => page.tagged('div').find((d) => d['aria-label'] === name)?.['aria-pressed']
  await page.fire('click', 'test.edit:crop')
  await page.click('编辑')
  expect({ picture: pressed('当前：灯塔'), step: pressed('test.edit:crop') }).toEqual({ picture: false, step: true })
})

it('in a focus view with nothing around the picture, 编辑 opens the editor as E does, and 输入 says why it is greyed', async () => {
  const { store, shown } = await focused(docOf(1, 0))
  const edit = vi.fn()
  const page = mount(<FocusBar store={store} focus={shown()} edit={edit} />)
  await page.click('3编辑')
  const input = page.tagged('button').find((b) => b['data-tip']?.startsWith('暂无输入'))
  expect({ opened: edit.mock.calls.length, greyed: input?.['aria-disabled'], tip: input?.['data-tip'] }).toEqual({
    opened: 1,
    greyed: 'true',
    tip: '暂无输入：把别的图连进来',
  })
})

it('in a focus view on a page that may only look, an empty 编辑 is greyed as 仅查看, says to ask the owner and opens nothing', async () => {
  const { store, shown } = await focused(docOf(1, 0))
  store.set({ principal: { ...store.state.principal, scopes: ['view'] } })
  const edit = vi.fn()
  const page = mount(<FocusBar store={store} focus={shown()} edit={edit} />)
  const button = page.tagged('button').find((b) => b['data-tip'] === ASK_TO_EDIT)
  await page.click('3编辑仅查看')
  expect({ greyed: button?.['aria-disabled'], badge: page.text().includes('编辑仅查看'), opened: edit.mock.calls.length }).toEqual({
    greyed: 'true',
    badge: true,
    opened: 0,
  })
})

it('a picture’s step cards in its focus view show the step its run is on, and a step its model refuses, by their dots', async () => {
  vi.useFakeTimers()
  vi.spyOn(api, 'checkSteps').mockResolvedValue([
    { id: 's1', costs: [] },
    { id: 's2', costs: [], blocker: '显存不足', cause: 'refused' },
  ])
  const page = scene(docOf(1, 0, ['s1', 's2']), {
    runs: [{ node: 'p', state: 'running', kind: 'steps', progress: 0.2, step: { index: 0, count: 1 } }],
    backend: { models: [], backends: [], runsOn: {} },
  } as unknown as Partial<Session>)
  await page.settle(() => vi.advanceTimersByTime(400))
  vi.useRealTimers()
  const names = page.tagged('span').filter((s) => s.class === 'focus-name' && s['data-tip'])
  const dots = page.tagged('span').flatMap((s) => (s.class?.startsWith('focus-state') ? [s.class] : []))
  expect({ dots, tips: names.map((s) => s['data-tip']) }).toEqual({
    dots: ['focus-state running', 'focus-state danger'],
    tips: ['20%', '不支持：显存不足'],
  })
})

it('a picture’s step card in its focus view with nothing made yet says in it that the step is still to be set up', async () => {
  vi.useFakeTimers()
  vi.spyOn(api, 'checkSteps').mockResolvedValue([{ id: 's1', costs: [], blocker: '还没有填写指令' }])
  const page = scene(docOf(1, 0, ['s1']), { backend: { models: [], backends: [], runsOn: {} } } as unknown as Partial<Session>)
  await page.settle(() => vi.advanceTimersByTime(400))
  vi.useRealTimers()
  expect(page.text()).toContain('待设置')
})

it.each<[string, Partial<Session['runs'][number]>, string]>([
  ['lights no step while its run waits in the queue', { state: 'queued' }, 'focus-state neutral'],
  [
    'shows the step its run comes to next as queued while the run makes the picture',
    { state: 'running', progress: 0.2 },
    'focus-state queued',
  ],
])('a picture’s step card in its focus view %s', async (_, run, dot) => {
  vi.useFakeTimers()
  vi.spyOn(api, 'checkSteps').mockResolvedValue([{ id: 's1', costs: [] }])
  const page = scene(docOf(1, 0, ['s1']), {
    runs: [{ node: 'p', kind: 'generate', ...run }],
    backend: { models: [], backends: [], runsOn: {} },
  } as unknown as Partial<Session>)
  await page.settle(() => vi.advanceTimersByTime(400))
  vi.useRealTimers()
  expect(page.tagged('span').flatMap((s) => (s.class?.startsWith('focus-state') ? [s.class] : []))).toEqual([dot])
})
