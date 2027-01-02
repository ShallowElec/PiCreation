import type { EdgeRecord, NodeRecord, ProjectDocument } from '@picreation/core'
import type { Contribution, Session } from '@picreation/kernel/shared/api'
import { frameBox, readFrame } from '@picreation/kernel/shared/frame'
import type { Step } from '@picreation/kernel/shared/steps'
import {
  castOf,
  defaultRecipe,
  IMAGE,
  nodeRect,
  PROMPT,
  promptSource,
  readImage,
  runRecipe,
  settingNode,
  storedTextMode,
  type ImageParams,
} from '@picreation/kernel/shared/image'
import { TEXT, TEXT_OUT, type TextMode } from '@picreation/kernel/shared/text'
import { act, useRef, useState } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createSweep } from '../../actions/image'
import { api } from '../../bridge'
import { mount } from '../../fakeDom'
import { goTo, videoFromShot } from '../../pages'
import { Store } from '../../store'
import { linOf, storyOf } from '../../storyboard/fakeStory'
import * as notices from '../../toast'
import { register } from '../../unsaved'
import type { AddRow } from '../addRows'
import { stateBox, toScreen, type Camera, type Rect } from '../camera'
import type { Picture } from '../layers/NodesLayer'
import type { StepKinds } from '../EditLayer'
import { TOOLBAR_EDGE } from '../geometry'
import { frameNameScale } from '../lod'
import { View } from '../view'
import { useAdding } from './useAdding'
import { DRAFT, useDraft, withDraft, type DraftState } from './useDraft'
import { useEditing, useEditMode } from './useEditMode'
import { NOTHING } from './useScene'

// The page's modules read the window and location at import. React checks the window for a focused iframe on each
// commit, and `act` warns unless told it runs in a test. Finishing a draft blurs the focused element, which it tells
// from other things on the page by `HTMLElement`.
vi.hoisted(() => {
  vi.stubGlobal('window', {
    HTMLIFrameElement: class {},
    innerWidth: 1600,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('HTMLElement', class {})
})
vi.mock(import('../../unsaved'), async (original) => (await import('../../fakeUnsaved')).forgetful(await original()))

/** The frames asked for and not yet drawn, by their ids; `frames(n)` draws n of them, 50 ms apart on the page's clock. */
let asked = new Map<number, (now: number) => void>()
let lastId = 0
let clock = 0
const frames = (n: number) =>
  act(() => {
    for (let i = 0; i < n; i++) {
      const due = [...asked.values()]
      asked.clear()
      due.forEach((draw) => draw((clock += 50)))
    }
  })
beforeEach(() => {
  asked = new Map()
  lastId = 0
  clock = 0
  vi.spyOn(performance, 'now').mockImplementation(() => clock)
  vi.stubGlobal('requestAnimationFrame', (draw: (now: number) => void) => {
    asked.set(++lastId, draw)
    return lastId
  })
  vi.stubGlobal('cancelAnimationFrame', (n: number) => asked.delete(n))
  vi.stubGlobal('matchMedia', () => ({ matches: false }))
})
afterEach(() => vi.restoreAllMocks())

const picture = {
  id: 'p',
  type: IMAGE,
  position: { x: 400, y: 300 },
  params: { name: '灯塔', recipe: null, results: [{ asset: `${'a'.repeat(64)}.png`, width: 4, height: 3 }], current: 0, size: 320 },
}

/** Where the canvas's camera starts. */
const START = { x: -100, y: 50, z: 0.7 }

/** Picture `p` (or with `text`, a card of that id that is no picture, as a text), with edit steps `edits`, on the canvas, with the canvas's camera somewhere of its own; what its edit mode does. */
function canvas(
  steps: StepKinds = new Map(),
  selected: { root: HTMLDivElement } | null = null,
  edits: Step[] = [],
  writing = false,
  ghost: Rect | null = null,
  frame: string | null = null,
  text: string | null = null,
  depth = true,
) {
  const node = { ...picture, params: { ...picture.params, steps: edits } }
  const p = readImage(node)
  if (!p) throw new Error('not a picture')
  const item: Picture = { node, p, rect: nodeRect(node, p), frame: undefined }
  let items = new Map([['p', item]])
  let solo = selected && !ghost && !frame && !text ? 'p' : null
  const store = new Store(
    {
      runs: [],
      preferences: { depthView: true },
      contributions: { entries: [...steps.values()] },
      document: { nodes: { p: node }, edges: {} },
      rev: 0,
      backend: { models: [], backends: [] },
      envs: [],
      components: [],
      principal: { scopes: ['view', 'edit', 'run', 'admin'] },
      plugins: { plugins: [] },
    } as unknown as Session,
    { state: 'idle' },
  )
  if (writing) store.set({ writeText: text ?? 'p' })
  const view = new View()
  view.setViewport({ w: 1600, h: 1000 })
  view.setCamera(START)
  const edit: { current: ReturnType<typeof useEditMode> | null } = { current: null }
  const state: { current: ReturnType<typeof useEditing> | null } = { current: null }
  // The new picture being written: only whether there is one is asked of it.
  const draftRef = {
    get current() {
      return ghost as unknown as DraftState['draft']
    },
  }
  function Probe() {
    const itemsRef = useRef(items)
    itemsRef.current = items
    state.current = useEditing(store, steps)
    edit.current = useEditMode({
      store,
      view,
      state: state.current,
      rootRef: useRef(selected?.root ?? null),
      itemsRef,
      items: [item],
      byId: items,
      restOf: (id) => {
        const f = readFrame(store.state.doc.nodes[id])
        return f ? frameBox(store.state.doc.nodes[id]!, f) : (items.get(id)?.rect ?? null)
      },
      solo,
      frame,
      card: selected ? text : null,
      ghost,
      draftRef,
      still: true,
      depth,
      setSelection: () => undefined,
      startDraft: () => undefined,
      steps,
    })
    return null
  }
  const page = mount(<Probe />)
  const modes = () => {
    if (!edit.current) throw new Error('not mounted')
    return edit.current
  }
  /** Whether the canvas shows the 3D view, and whether the page is in it: not on its way out. */
  const held = () => ({ open: view.open !== null, focused: state.current?.editing?.focused })
  /** A new picture being written at `rect`, or none, as once it is made or left. */
  const write = (rect: Rect | null) => {
    ghost = rect
    page.show(<Probe />)
  }
  /** The picture shown `h` high, as the result of a step that changes its shape is. */
  const reshape = (h: number) => {
    const frame = { asset: `${'b'.repeat(64)}.png`, width: 400, height: Math.round((400 * h) / item.rect.w) }
    items = new Map([['p', { ...item, rect: { ...item.rect, h }, frame }]])
    page.show(<Probe />)
  }
  /** The picture's box on the canvas drawn at `rect`, as when a step has run that changes the shape of its card. */
  const rebox = (rect: Rect) => {
    items = new Map([['p', { ...item, rect }]])
    page.show(<Probe />)
  }
  /** The kernel has made the text added, as node `id`. */
  const made = (id: string) => {
    act(() => store.set({ added: [{ key: text ?? '', asks: { command: 'node.create', args: null, id: 'r' }, id }] }))
    text = id
    page.show(<Probe />)
  }
  /** Picture `id` selected on its own, or none, once another page has had the canvas's place when it is `left`. */
  const select = (id: string | null, left = false) => {
    if (left) page.show(null)
    solo = id
    page.show(<Probe />)
  }
  /** Another picture `id` on the canvas, beside the first. */
  const add = (id: string) => {
    const other = { ...node, id }
    items = new Map([...items, [id, { ...item, node: other }]])
    store.set({ doc: { ...store.state.doc, nodes: { ...store.state.doc.nodes, [id]: other } } } as never)
    page.show(<Probe />)
  }
  /** The picture is on the canvas no more. */
  const drop = () => {
    items = new Map()
    page.show(<Probe />)
  }
  return {
    store,
    view,
    modes,
    drop,
    held,
    add,
    reshape,
    rebox,
    write,
    made,
    select,
    item,
    page: () => state.current?.page,
    editing: () => state.current?.editing ?? null,
  }
}

it.each([3, 20])('returning to the canvas %i frames into a switch back to 3D restores its camera', (between) => {
  const { view, modes, held } = canvas()
  const before = view.camera
  act(() => modes().openDepth('p'))
  frames(20)
  act(() => modes().toggleDepth())
  const into = view.flight
  frames(2)
  expect(held()).toEqual({ open: true, focused: false })
  frames(18)
  expect(view.open).toBeNull()
  expect(view.camera).not.toEqual(before)
  act(() => modes().toggleDepth())
  expect([into, view.flight]).toEqual([420, 420])
  frames(between)
  expect(held()).toEqual({ open: true, focused: true })
  act(() => modes().exitEdit())
  frames(20)
  expect({ open: view.open, after: view.camera }).toEqual({ open: null, after: before })
})

it.each([
  ['in 3D', (modes: ReturnType<ReturnType<typeof canvas>['modes']>) => modes.openDepth('p')],
  ['flat', (modes: ReturnType<ReturnType<typeof canvas>['modes']>) => void modes.enterEdit('p')],
])('another tab taken over a picture’s page open %s closes the page and leaves the canvas’s camera as it was before it', (_, open) => {
  const { store, view, modes, select } = canvas()
  act(() => open(modes()))
  frames(20)
  act(() => store.set({ edited: { node: 'p', step: null } }))
  const now = () => ({ camera: view.camera, open: view.open, edited: store.state.edited })
  const during = now()
  select('p', true)
  const before = { camera: START, open: null }
  expect(now()).toEqual({ ...before, edited: null })
  expect(during).not.toMatchObject(before)
})

it.each([
  ['its way back goes to the storyboard it was opened from', {}, 'board'],
  ['the 画布 tab stays on the canvas', { stay: true }, 'canvas'],
])('from a picture’s page, %s', async (_, how, workspace) => {
  const { store, modes } = canvas()
  store.set({ workspace: 'canvas' })
  act(() => void modes().openPicture({ node: 'p', from: 'board' }))
  await act(async () => modes().exitEdit(how))
  expect(store.state.workspace).toBe(workspace)
})

it('a picture removed by someone else while the person is in a place leaves them there', () => {
  const { store, modes, drop, editing } = canvas()
  act(() => void modes().openPicture({ node: 'p', from: 'board' }))
  act(() => store.set({ place: { place: 'settings' } }))
  act(() => drop())
  expect([store.state.place.place, editing()]).toEqual(['settings', null])
})

it('a picture’s page opened from the storyboard goes back there though something on it cannot be saved, which stays with the writer', async () => {
  const { store, modes, editing } = canvas()
  act(() => void modes().openPicture({ node: 'p', from: 'board' }))
  const release = register({ left: () => '局部重绘：磁盘已满', save: () => Promise.resolve(false) })
  await act(async () => modes().exitEdit())
  release()
  expect([store.state.workspace, editing()]).toEqual(['board', null])
})

it('an input opened from the 3D view opens in 3D itself, starting where the camera is, and leads back to where the first was opened', async () => {
  const { store, view, modes, editing, held, add } = canvas()
  add('q')
  act(() => void modes().openPicture({ node: 'p', from: 'board' }, true))
  frames(20)
  const at = { x: 30, y: 40, z: 1.5 }
  act(() => modes().openInput('q', at))
  expect({ camera: view.camera, node: editing()?.node, open: view.open?.node, focused: held().focused }).toEqual({
    camera: at,
    node: 'q',
    open: 'q',
    focused: true,
  })
  frames(20)
  await act(async () => modes().exitEdit())
  frames(20)
  expect({ camera: view.camera, open: view.open, workspace: store.state.workspace }).toEqual({
    camera: START,
    open: null,
    workspace: 'board',
  })
})

it('an input without a page, as a text, shows on the canvas from the 3D view', () => {
  const { store, view, modes, editing } = canvas()
  act(() => modes().openDepth('p'))
  frames(20)
  act(() => modes().openInput('words', { x: 30, y: 40, z: 1.5 }))
  expect({ page: editing(), open: view.open, shown: store.state.showNode }).toEqual({ page: null, open: null, shown: 'words' })
})

it('taking the crop tool in depth lays the picture flat without adding an empty step', () => {
  const execute = vi.spyOn(api, 'execute')
  const crop = {
    plugin: 'test.steps',
    id: 'crop',
    enabled: true,
    data: { version: 1, media: ['image'], needs: [], defaults: {}, settings: { crop: { type: 'crop' } } },
  }
  const { page, modes, view } = canvas(new Map([['test.steps:crop', crop as unknown as Contribution<'editSteps'>]]))
  act(() => modes().openDepth('p'))
  frames(20)
  act(() => page()?.do.take('test.steps:crop'))
  frames(20)
  expect({ open: view.open, cell: page()?.at.cell, card: page()?.at.card, pointer: page()?.at.pointer }).toEqual({
    open: null,
    cell: 'test.steps:crop',
    card: null,
    pointer: 'tool',
  })
  act(() => void page()?.do.putAway())
  expect(page()?.at.panel).toBe('original')
  expect(execute).not.toHaveBeenCalled()
})

it.each([
  ['O, while no backend can find objects', 'object', []],
  ['B, while no backend can run a step that masks', 'brush', ['inpaint']],
] as const)('a mask shortcut takes up the tool but adds no step: %s', (_, tool, needs) => {
  const execute = vi.spyOn(api, 'execute')
  const inpaint = {
    plugin: 'test.steps',
    id: 'inpaint',
    enabled: true,
    data: { version: 1, media: ['image'], needs, defaults: {}, settings: { mask: { type: 'mask' } } },
  }
  const { page, modes } = canvas(new Map([['test.steps:inpaint', inpaint as unknown as Contribution<'editSteps'>]]))
  act(() => void modes().enterEdit('p'))
  act(() => page()?.do.markWith(tool))
  expect(page()?.at).toMatchObject({ marks: 'ways', cell: 'test.steps:inpaint', card: null })
  expect(execute).not.toHaveBeenCalled()
})

it.each<[string, 'failed' | 'done', string | null, 'enterEdit' | 'openDepth', boolean?]>([
  ['by E, on the step its last run failed on', 'failed', 'up', 'enterEdit'],
  ['by E, on the picture its last run made', 'done', null, 'enterEdit'],
  ['by Enter, in 3D on the picture as used', 'failed', null, 'openDepth'],
  ['by Enter with the 3D view off, as by E', 'failed', 'up', 'openDepth', false],
])('a picture opens %s', (_, state, step, how, depth = true) => {
  const upscale = {
    plugin: 'test.steps',
    id: 'upscale',
    enabled: true,
    data: { version: 1, media: ['image'], needs: [], defaults: {}, settings: {} },
  }
  const kinds = new Map([['test.steps:upscale', upscale as unknown as Contribution<'editSteps'>]])
  const steps = [{ id: 'up', on: true, kind: 'test.steps:upscale', version: 1, settings: {} }]
  const { store, modes, editing } = canvas(kinds, null, steps, false, null, null, null, depth)
  act(() => store.set({ runs: new Map([['p', { node: 'p', state, kind: 'steps', message: '显存不足' }]]) } as never))
  act(() => void modes()[how]('p'))
  expect({ step: editing()?.step, focused: editing()?.focused }).toEqual({ step, focused: how === 'openDepth' && depth })
})

it('an edit tool lets go of the pointer while the picture runs', () => {
  const paint = {
    plugin: 'test.steps',
    id: 'paint',
    enabled: true,
    data: { version: 1, media: ['image'], needs: ['inpaint'], defaults: {}, settings: { mask: { type: 'mask', required: '选区' } } },
  }
  const { store, modes, page } = canvas(new Map([['test.steps:paint', paint as unknown as Contribution<'editSteps'>]]))
  act(() => void modes().openPicture({ node: 'p', tool: 'test.steps:paint' }))
  expect(page()?.at.pointer).toBe('tool')
  act(() => store.set({ runs: new Map([['p', { state: 'queued' }]]) } as never))
  expect(page()?.at.pointer).toBe('arrow')
})

it('a tool that works at once runs what was set while its last change ran, once that run ends', async () => {
  vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 0, result: null })
  vi.spyOn(api, 'checkSteps').mockResolvedValue([])
  const runSteps = vi.spyOn(api, 'runSteps').mockResolvedValue(undefined)
  const turn = {
    plugin: 'test.steps',
    id: 'turn',
    enabled: true,
    data: { version: 1, media: ['image'], needs: [], defaults: { by: 0 }, settings: { by: { type: 'number', title: '旋转' } } },
  }
  const { store, modes, page } = canvas(new Map([['test.steps:turn', turn as unknown as Contribution<'editSteps'>]]))
  act(() => void modes().openPicture({ node: 'p', tool: 'test.steps:turn' }))
  act(() => store.set({ runs: new Map([['p', { node: 'p', state: 'running', kind: 'steps', progress: 0 }]]) } as never))
  await act(async () => page()?.set.now({ by: 90 }))
  expect(runSteps).not.toHaveBeenCalled()
  await act(async () => store.set({ runs: new Map() }))
  expect(runSteps.mock.calls).toEqual([['p', page()?.hand?.id, { free: true }]])
})

/** A canvas root whose selected card has parts at `parts` (left, right) on screen, as the page lays them out. */
const rootWith = (parts: Record<string, readonly [number, number]>) => {
  const box = ([left, right]: readonly [number, number]) => ({ left, right, top: 200, bottom: 300 })
  const cls = { title: '.card2d-title', port: '.port2d', out: '.card2d-out' }
  const card = {
    querySelectorAll: (selector: string) =>
      Object.entries(parts)
        .filter(([part]) => selector.includes(cls[part as keyof typeof cls]))
        .map(([, p]) => ({ getBoundingClientRect: () => box(p) })),
  }
  return {
    getBoundingClientRect: () => ({ left: 0, top: 0 }),
    querySelector: (selector: string) => (selector.startsWith('[data-node') ? card : null),
  } as unknown as HTMLDivElement
}

it.each([
  ['sits clear of the rail and the window’s right edge', { title: [100, 420], port: [75, 99] }, 0],
  ['has its input ports under the tool rail', { title: [80, 400], port: [55, 79] }, 17],
  ['has its output port past the window’s right edge', { title: [1200, 1560], out: [1562, 1590] }, -14],
] as const)('a selected card whose ports hang out of its body is brought wholly into view: it %s', (_, parts, dx) => {
  vi.stubGlobal('CSS', { escape: (s: string) => s })
  const { view } = canvas(new Map(), { root: rootWith(parts) })
  const before = view.camera.x
  frames(21)
  expect(view.camera.x - before).toBe(dx)
})

it.each<[string, [id: string | null, left?: boolean][], [number, number]]>([
  ['selected after the one it opened with is flown to', [['q']], [0, 17]],
  ['selected after it opened with none is flown to', [[null, true], ['q']], [0, 17]],
  ['selected as it opens again, for the shot another page was at, is in sight from the first frame', [['q', true]], [17, 17]],
  ['selected already as it opens again is left where the person has panned it', [['p', true]], [0, 0]],
])('on the canvas, a card partly out of sight %s', (_, picks, [stands, heads]) => {
  vi.stubGlobal('CSS', { escape: (s: string) => s })
  // Its ports are 17 px under the tool rail.
  const { view, select } = canvas(new Map(), { root: rootWith({ title: [80, 400], port: [55, 79] }) })
  frames(21)
  view.setCamera(START)
  for (const pick of picks) select(...pick)
  frames(1)
  expect([view.camera.x - START.x, view.heading.x - START.x]).toEqual([stands, heads])
})

it('a selected card is brought into sight again as the canvas opens in a window made smaller meanwhile', () => {
  vi.stubGlobal('CSS', { escape: (s: string) => s })
  const root = Object.assign(rootWith({ title: [800, 1120], out: [1122, 1150] }), { clientWidth: 1600, clientHeight: 1000 })
  const { view, select } = canvas(new Map(), { root })
  frames(21)
  Object.assign(root, { clientWidth: 1100 })
  select('p', true)
  act(() => view.setViewport({ w: 1100, h: 1000 }))
  frames(1)
  expect(view.camera).toEqual({ ...START, x: START.x - 74 })
})

it('a selected card made taller, as a 9:16 picked for it makes it, brings the camera along until its foot shows again', () => {
  vi.stubGlobal('CSS', { escape: (s: string) => s })
  let bottom = 300
  const card = { querySelectorAll: () => [{ getBoundingClientRect: () => ({ left: 100, right: 420, top: 200, bottom }) }] }
  const root = {
    getBoundingClientRect: () => ({ left: 0, top: 0 }),
    querySelector: (selector: string) => (selector.startsWith('[data-node') ? card : null),
  } as unknown as HTMLDivElement
  const { view, reshape, item } = canvas(new Map(), { root })
  frames(21)
  const before = view.camera.y
  bottom = 1000
  reshape(item.rect.h * 2)
  frames(21)
  // The room ends 64 px above the window's foot (CARD_ROOM): the card's foot at 1000 comes up to 936.
  expect(view.camera.y - before).toBe(-64)
})

it('a selected card the inspector is unfolded over is brought out from under it, as a card newly selected is', () => {
  vi.stubGlobal('CSS', { escape: (s: string) => s })
  const card = { querySelectorAll: () => [{ getBoundingClientRect: () => ({ left: 1200, right: 1520, top: 300, bottom: 580 }) }] }
  // The inspector as it rests at the window's right, 320 wide and 60 from its top; closed, none.
  const inspector = { offsetLeft: 1264, offsetTop: 60, offsetWidth: 320, offsetHeight: 800 }
  let folded = true
  const root = {
    getBoundingClientRect: () => ({ left: 0, top: 0 }),
    querySelector: (selector: string) =>
      selector.startsWith('[data-node') ? card : !folded && selector.includes('.inspector') ? inspector : null,
  } as unknown as HTMLDivElement
  const { view, store } = canvas(new Map(), { root })
  act(() => store.set({ inspectorFolded: true }))
  frames(21)
  const before = view.camera.x
  folded = false
  act(() => store.set({ inspectorFolded: false }))
  frames(21)
  expect(view.camera.x - before).toBeLessThan(-250)
})

it.each([
  ['just added to write in comes near enough to read, as a new picture’s card does', true, null, 1],
  ['selected to look at keeps the zoom it has', false, null, 0.7],
  ['that is a text just added to write in comes near enough to read too', true, 'k', 1],
])('a card %s', (_, writing, text, zoom) => {
  vi.stubGlobal('CSS', { escape: (s: string) => s })
  const box = { querySelectorAll: () => [{ getBoundingClientRect: () => ({ left: 600, right: 824, top: 300, bottom: 380 }) }] }
  const root = {
    getBoundingClientRect: () => ({ left: 0, top: 0 }),
    querySelector: (selector: string) => (selector.startsWith('[data-node') ? box : null),
  } as unknown as HTMLDivElement
  const { view, store, made } = canvas(new Map(), { root }, [], writing, null, null, text)
  // The card lets go of the ask as its field takes the keys, before the camera has measured it.
  act(() => store.set({ writeText: null }))
  // So may the kernel have made it by then.
  if (text) made('p')
  frames(21)
  expect(view.camera.z).toBeCloseTo(zoom)
})

const DRAFT_AT = { x: 0, y: 0, w: 320, h: 240 }

it('a new picture’s card is brought up until its run button shows where it rests, though its prompt is written apart from it', () => {
  vi.stubGlobal('CSS', { escape: (s: string) => s })
  const body = { dataset: { prompt: 'docked' } as { prompt?: string } }
  // 700 is the foot of its picture alone, 980 that of the card with its words and run button under it.
  const box = () => ({ left: 600, right: 920, top: 460, bottom: body.dataset.prompt ? 700 : 980 })
  const card = { querySelectorAll: () => [{ getBoundingClientRect: box }] }
  const root = {
    getBoundingClientRect: () => ({ left: 0, top: 0 }),
    querySelector: (selector: string) =>
      selector === '.draft-card' ? card : selector === '.card2d-body[data-prompt]' && body.dataset.prompt ? body : null,
  } as unknown as HTMLDivElement
  const { view } = canvas(new Map(), { root }, [], false, DRAFT_AT)
  view.setCamera({ ...START, z: 1 })
  const before = view.camera.y
  frames(21)
  // The room ends 64 px above the window's foot, 1000 high (CARD_ROOM).
  expect(view.camera.y - before).toBe(-44)
  expect(body.dataset.prompt).toBe('docked')
})

/** A canvas whose camera has come to a new picture's card to write it; `grow` has that card reach past the window's foot. */
function atDraft() {
  vi.stubGlobal('CSS', { escape: (s: string) => s })
  let bottom = 468
  const card = { querySelectorAll: () => [{ getBoundingClientRect: () => ({ left: 600, right: 824, top: 300, bottom }) }] }
  const root = {
    getBoundingClientRect: () => ({ left: 0, top: 0 }),
    querySelector: (selector: string) => (selector === '.draft-card' ? card : null),
  } as unknown as HTMLDivElement
  const page = canvas(new Map(), { root }, [], false, DRAFT_AT)
  frames(21)
  expect(page.view.camera.z).toBeCloseTo(1)
  const grow = () => {
    const { y } = page.view.camera
    bottom = 1000
    page.write({ ...DRAFT_AT, h: 480 })
    frames(21)
    expect(page.view.camera.y).toBeLessThan(y)
  }
  return { ...page, grow }
}
const rounded = ({ x, y, z }: Camera) => [x, y, z].map((v) => v.toFixed(3))
/** Moves the camera as the person does, and tells where to. */
const moved = (view: View, to: Partial<Camera>) => {
  view.setCamera({ ...view.camera, ...to })
  return view.camera
}
it.each<[string, (view: View, grow: () => void) => Camera, number]>([
  ['goes back to where it was', () => START, 21],
  [
    'with motion reduced is back on the next frame',
    () => {
      vi.stubGlobal('matchMedia', () => ({ matches: true }))
      return START
    },
    1,
  ],
  ['stays where the person has panned it since', (view) => moved(view, { x: 900 }), 21],
  ['stays as the person has zoomed it since', (view) => moved(view, { z: 1.4 }), 21],
  [
    'goes back to where it was though the card, grown past the window’s foot, brought it on since',
    (_, grow) => {
      grow()
      return START
    },
    21,
  ],
  [
    'goes back to where the person had panned it before the card, grown past the window’s foot, brought it on',
    (view, grow) => {
      const panned = moved(view, { x: 900 })
      grow()
      return panned
    },
    21,
  ],
])('the camera that came to a new picture’s card to write it, once the card is left, %s', async (_, meanwhile, n) => {
  const { view, modes, write, grow } = atDraft()
  const back = meanwhile(view, grow)
  await act(() => modes().backFromDraft(() => write(null)))
  frames(n)
  expect(rounded(view.camera)).toEqual(rounded(back))
})

it('coming back to a different shot’s draft at the same size brings it close enough to write in', () => {
  const { view, write, select } = atDraft()
  moved(view, { z: 0.5 })
  select(null, true)
  frames(21)
  expect(view.camera.z).toBeCloseTo(0.5)
  write({ ...DRAFT_AT, x: 1800 })
  frames(21)
  expect(view.camera.z).toBeCloseTo(1)
})

it('leaving a new picture already in sight keeps the camera, which came to the one made before it', async () => {
  const { view, modes, write } = atDraft()
  const { camera } = view
  write(null)
  write({ ...DRAFT_AT, h: 200 })
  frames(21)
  await act(() => modes().backFromDraft(() => write(null)))
  frames(21)
  expect(rounded(view.camera)).toEqual(rounded(camera))
})

it('the camera stays for a new picture begun while the kernel keeps the one just left', async () => {
  const { view, modes, write } = atDraft()
  const { camera } = view
  await act(() => modes().backFromDraft(() => [null, { ...DRAFT_AT, h: 200 }].forEach(write)))
  // Sent back, it would come to the new one and stand here again by the time it rests.
  expect(rounded(view.heading)).toEqual(rounded(camera))
  frames(21)
  expect(rounded(view.camera)).toEqual(rounded(camera))
})

it.each([
  ['under the open minimap comes up until it is clear of it', 700, -112],
  ['larger than the room is left where it is', -400, 0],
])('a frame selected %s', (_, top, dy) => {
  vi.stubGlobal('CSS', { escape: (s: string) => s })
  // The frame's box on screen, 600 × 200, or 1400 tall, near the window's foot; its name inside it.
  const element = {
    getBoundingClientRect: () => ({ left: 300, right: 900, top, bottom: 900 }),
    querySelectorAll: () => [],
  }
  const root = {
    getBoundingClientRect: () => ({ left: 0, top: 0 }),
    querySelector: (selector: string) => (selector === '[data-frame="f"]' ? element : null),
  } as unknown as HTMLDivElement
  const { view } = canvas(new Map(), { root }, [], false, null, 'f')
  // The minimap and the zoom pill take 200 px of the window's foot, 1000 high: the room ends 12 px above them.
  view.insets.bottomRight = { w: 256, h: 200 }
  const before = view.camera.y
  frames(21)
  expect(view.camera.y - before).toBe(dy)
})

it.each([
  ['on the takeoff paint', 1, START],
  ['in mid-flight', 4, expect.not.objectContaining(START)],
] as const)('leaves the camera in place when the person releases agent follow %s', async (_, paints, position) => {
  const { store, view } = canvas(new Map(), { root: rootWith({}) }, [], false, null, 'none')
  const arrived = vi.fn()
  act(() => store.set({ agentEdit: { workspace: 'canvas', ids: ['p'], arrived } }))
  expect(view.heading).not.toEqual(START)
  frames(paints)
  const at = view.camera
  expect(at).toEqual(position)
  expect(at).not.toEqual(view.heading)
  await act(async () => store.set({ agentEdit: null }))
  frames(20)
  expect(view.camera).toEqual(at)
  expect(view.pulsed).toBeNull()
  expect(arrived).not.toHaveBeenCalled()
})

it.each([
  ['after the flight', false, 12],
  ['on the first paint with reduced motion', true, 1],
] as const)('waits for the edited card to be drawn and marks its arrival above the dock %s', async (_, reduced, paints) => {
  const { store, view, add, item } = canvas(new Map(), { root: rootWith({}) }, [], false, null, 'none')
  const before = { ...START, x: -5200, y: 1800 }
  view.setCamera(before)
  vi.stubGlobal('matchMedia', () => ({ matches: reduced }))
  const landings: Camera[] = []
  const arrived = () => landings.push(view.camera)
  act(() => store.set({ agentEdit: { workspace: 'canvas', ids: ['late'], arrived } }))
  frames(12)
  await act(async () => undefined)
  expect(view.camera).toEqual(before)
  expect(landings).toEqual([])

  // The dock has grown by the time the card is drawn.
  const top = 500
  const dock = Object.assign(document.createElement('div'), {
    getBoundingClientRect: () => ({ left: 0, top, width: view.viewport.w, height: view.viewport.h - top }),
  })
  vi.spyOn(document, 'querySelector').mockImplementation((selector) => (selector === '.ask-panel' ? dock : null))
  add('late')
  frames(paints)
  await act(async () => undefined)
  const { x, y } = toScreen(view.camera, item.rect)
  expect(x).toBeGreaterThan(0)
  expect(x + item.rect.w * view.camera.z).toBeLessThan(view.viewport.w)
  expect(y).toBeGreaterThan(0)
  expect(y + item.rect.h * view.camera.z).toBeLessThan(top)
  expect(landings).toEqual([view.camera])
  expect(view.pulsed).toMatchObject({ id: 'late', still: reduced })
  expect([...store.state.selected]).toEqual([])
  add('other')
  frames(12)
  await act(async () => undefined)
  expect(landings).toHaveLength(1)
})

it.each([
  ['is open and leaves only a strip', false],
  ['is on its way out', true],
])('shows the edited card large enough to read in a narrow window whose conversation %s', (_, closing) => {
  const { store, view, item } = canvas(new Map(), { root: rootWith({}) }, [], false, null, 'none')
  act(() => view.setViewport({ w: 480, h: 740 }))
  const box = { left: 46, top: 54, width: 420, height: 590 }
  const talk = Object.assign(document.createElement('div'), { getBoundingClientRect: () => box })
  vi.spyOn(document, 'querySelector').mockImplementation((selector) =>
    selector === '.ask-panel' || (closing && selector.endsWith('[inert]')) ? talk : null,
  )
  act(() => store.set({ agentEdit: { workspace: 'canvas', ids: ['p'], arrived: () => undefined } }))
  const { x, y } = toScreen(view.heading, item.rect)
  expect(view.heading.z).toBeGreaterThan(0.5)
  expect([x >= 56, y >= 48, x + item.rect.w * view.heading.z <= 480, y + item.rect.h * view.heading.z <= 740]).not.toContain(false)
})

it('a storyboard added above what is in sight, larger than the window, comes into it whole, its title clear of the bars along the top', () => {
  const { store, view } = canvas(new Map(), { root: rootWith({}) }, [], false, null, 'none')
  const params = { name: '夜航', w: 3000, h: 700, collapsed: false }
  const frame = { id: 'f', type: 'frame', position: { x: 5000, y: -3000 }, params }
  act(() => store.set({ doc: { nodes: { ...store.state.doc.nodes, f: frame }, edges: {} } }))
  act(() => store.set({ bringIntoSight: { ids: ['f'] } }))
  frames(21)
  const { z } = view.camera
  // The title, 22 px tall before it is scaled, stands on the frame's upper edge.
  const from = toScreen(view.camera, { x: 5000, y: -3000 - 22 * frameNameScale(z) })
  const to = toScreen(view.camera, { x: 8000, y: -2300 })
  expect([from.x >= TOOLBAR_EDGE.left, from.y >= TOOLBAR_EDGE.top, to.x <= 1600, to.y <= 1000]).toEqual([true, true, true, true])
})

it('a picture the editor shows at another shape, as a crop makes it, is framed again in the middle of the window', () => {
  const { view, modes, reshape, item } = canvas()
  act(() => void modes().enterEdit('p'))
  frames(20)
  const middle = () => toScreen(view.camera, { x: item.rect.x + item.rect.w / 2, y: item.rect.y + item.rect.h })
  const entered = toScreen(view.camera, { x: item.rect.x + item.rect.w / 2, y: item.rect.y + item.rect.h / 2 })
  reshape(item.rect.h * 2)
  frames(20)
  const reshaped = middle()
  expect({ x: Math.round(reshaped.x), y: Math.round(reshaped.y) }).toEqual({ x: Math.round(entered.x), y: Math.round(entered.y) })
})

it.each([
  ['as fitted', 20, false, 768, 763],
  ['where a person panned it', 20, true, 768, 763],
  ['on its way there as the page opens', 4, false, 768, 763],
  // 0.84375, which the arithmetic of the box puts now below and now above.
  ['as fitted, in a shape on the edge of rounding', 20, false, 864, 616],
])('a picture whose box on the canvas changes under it, as once a crop has run, stays %s on screen', (_, opened, panned, height, crop) => {
  const { view, modes, rebox, item } = canvas()
  const boxed = (width: number) => stateBox({ ...item.rect, h: (item.rect.w * height) / width }, height / 1024)
  const whole = boxed(1024)
  rebox(whole)
  act(() => void modes().enterEdit('p'))
  frames(opened)
  if (panned) act(() => view.setCamera({ ...view.camera, x: view.camera.x - 90 }))
  const grown = boxed(crop)
  const seen = (camera: Camera, r: Rect) => {
    const at = [toScreen(camera, r), toScreen(camera, { x: r.x + r.w, y: r.y + r.h })]
    return at.flatMap((p) => [Math.round(p.x), Math.round(p.y)])
  }
  const [now, end] = [seen(view.camera, whole), seen(view.heading, whole)]
  rebox(grown)
  expect(seen(view.camera, grown)).toEqual(now)
  frames(20)
  expect(seen(view.camera, grown)).toEqual(end)
})

it('a picture padded on one side, shown as its result with the pad tool down, is framed again in the middle with no room for the border', () => {
  const pad = {
    plugin: 'test.steps',
    id: 'pad',
    enabled: true,
    data: { version: 1, media: ['image'], needs: [], defaults: {}, settings: { pad: { type: 'pad' } } },
  }
  const step = { id: 's', on: true, kind: 'test.steps:pad', version: 1, settings: { pad: { left: 200, top: 0, right: 0, bottom: 0 } } }
  const { store, view, modes, reshape, item } = canvas(new Map([['test.steps:pad', pad as unknown as Contribution<'editSteps'>]]), null, [
    step,
  ])
  act(() => void modes().enterEdit('p', 's'))
  act(() => store.set({ tool: 'select' }))
  frames(20)
  const middle = (h: number) => toScreen(view.camera, { x: item.rect.x + item.rect.w / 2, y: item.rect.y + h / 2 })
  const down = middle(item.rect.h)
  reshape(item.rect.h * 0.6)
  frames(20)
  const result = middle(item.rect.h * 0.6)
  expect({ x: Math.round(result.x), y: Math.round(result.y) }).toEqual({ x: Math.round(down.x), y: Math.round(down.y) })
})

it.each([
  ['beside the open inspector, in the middle of the room left of it', false, 98 + (1600 - 356 - 120) / 2],
  ['with the inspector folded, in the room past the tool rail', true, 98 + (1600 - 120) / 2],
])('a picture with a border being added round it is framed with the border %s', (_, folded, middle) => {
  const pad = {
    plugin: 'test.steps',
    id: 'pad',
    enabled: true,
    data: { version: 1, media: ['image'], needs: [], defaults: {}, settings: { pad: { type: 'pad' } } },
  }
  const step = { id: 's', on: true, kind: 'test.steps:pad', version: 1, settings: { pad: { left: 0, top: 0, right: 400, bottom: 0 } } }
  const { store, view, modes, reshape, item, page } = canvas(
    new Map([['test.steps:pad', pad as unknown as Contribution<'editSteps'>]]),
    null,
    [step],
  )
  reshape(item.rect.h)
  act(() => store.set({ pageFolded: folded }))
  act(() => void modes().enterEdit('p', 's'))
  act(() => page()?.do.fix())
  frames(20)
  // The border is 400 of the picture's 400 pixels: as wide again as the picture, on its right.
  const [left, right] = [toScreen(view.camera, item.rect), toScreen(view.camera, { x: item.rect.x + 2 * item.rect.w, y: 0 })]
  expect(Math.round((left.x + right.x) / 2)).toBe(middle)
})

it('a step whose edge handles come up as the editor opens on it from the focus view still flattens the focus view away', () => {
  const pad = {
    plugin: 'test.steps',
    id: 'pad',
    enabled: true,
    data: { version: 1, media: ['image'], needs: [], defaults: {}, settings: { pad: { type: 'pad' } } },
  }
  const step = { id: 's', on: true, kind: 'test.steps:pad', version: 1, settings: { pad: { left: 200, top: 0, right: 0, bottom: 0 } } }
  const { page, modes, view, reshape, item } = canvas(new Map([['test.steps:pad', pad as unknown as Contribution<'editSteps'>]]), null, [
    step,
  ])
  reshape(item.rect.h)
  act(() => modes().openDepth('p'))
  frames(20)
  act(() => void modes().enterEdit('p', 's'))
  act(() => page()?.do.fix())
  frames(20)
  expect({ tool: page()?.at.pointer, depth: view.open, card: page()?.at.card }).toEqual({ tool: 'tool', depth: null, card: 's' })
})

it('the picture moves over as 设定与素材 opens beside its page', () => {
  const { store, view, modes, item } = canvas()
  act(() => void modes().enterEdit('p'))
  act(() => store.set({ panels: { canvas: { left: true, right: true } } }))
  frames(20)
  const middle = toScreen(view.camera, { x: item.rect.x + item.rect.w / 2, y: 0 })
  expect(Math.round(middle.x)).toBe(300 + 98 + (1600 - 300 - 356 - 120) / 2)
})

it('a picture reshaped by a step chosen as the editor opens is framed in the middle of the window', () => {
  const { view, modes, reshape, item } = canvas()
  act(() => {
    modes().enterEdit('p')
    reshape(item.rect.h * 0.5)
  })
  frames(20)
  const middle = toScreen(view.camera, { x: item.rect.x + item.rect.w / 2, y: item.rect.y + item.rect.h * 0.25 })
  // Clear of the header, the rail, the panel and the row of states.
  expect({ x: Math.round(middle.x), y: Math.round(middle.y) }).toEqual({ x: 98 + (1600 - 356 - 120) / 2, y: 108 + (1000 - 226) / 2 })
})

/**
 * Picture `p`, made first from 雪山 with picture `q` as its reference and then from 灯塔, with no input now, on the
 * canvas, showing its first result; what a new picture started from it with `start` starts with: its prompt and inputs.
 */
function startedFrom(
  start: (modes: ReturnType<typeof useEditMode>) => void,
  backendInfo?: object,
  settingsModel = 'm',
  shownKind?: 'video' | 'audio',
) {
  const offers = { models: [], samplers: [], schedulers: [], capabilities: [], controls: [] }
  const recipe = (prompt: string) => defaultRecipe({ model: 'm', tier: '', width: 512, height: 384, count: 1 }, offers, prompt)
  const result = (prompt: string, i: number, inputs: { role: 'reference'; node: string; asset: string }[]) => ({
    asset: `${String(i).repeat(64)}.${shownKind === 'video' ? 'mp4' : shownKind === 'audio' ? 'wav' : 'png'}`,
    ...(shownKind ? { kind: shownKind } : {}),
    width: 4,
    height: 3,
    made: { recipe: recipe(prompt), inputs, seed: i },
  })
  const q = { ...picture, id: 'q', position: { x: 0, y: 0 } }
  const results = [result('雪山', 1, [{ role: 'reference', node: 'q', asset: q.params.results[0]!.asset }]), result('灯塔', 2, [])]
  const node = { ...picture, params: { ...picture.params, recipe: recipe('灯塔'), results, current: 0, steps: [], outputs: {} } }
  const p = readImage(node)
  if (!p) throw new Error('not a picture')
  const item: Picture = { node, p, rect: nodeRect(node, p), frame: undefined }
  const items = new Map([['p', item]])
  const store = new Store(
    {
      runs: [],
      preferences: {},
      principal: { scopes: ['edit', 'run'] },
      document: { nodes: { p: node, q }, edges: {} },
      rev: 0,
      backend: backendInfo ?? { models: [], backends: [], runsOn: {} },
      settings: { model: settingsModel, tier: '', width: 512, height: 384, count: 1 },
    } as unknown as Session,
    { state: 'idle' },
  )
  const view = new View()
  view.setViewport({ w: 1600, h: 1000 })
  const startDraft = vi.fn()
  const edit: { current: ReturnType<typeof useEditMode> | null } = { current: null }
  function Probe() {
    edit.current = useEditMode({
      store,
      view,
      state: useEditing(store, new Map()),
      rootRef: useRef(null),
      itemsRef: useRef(items),
      items: [item],
      byId: items,
      restOf: (id) => items.get(id)?.rect ?? null,
      solo: null,
      frame: null,
      card: null,
      ghost: null,
      draftRef: { current: null },
      still: true,
      depth: true,
      setSelection: () => undefined,
      startDraft,
      steps: new Map(),
    })
    return null
  }
  mount(<Probe />)
  if (edit.current) start(edit.current)
  const [, inputs, made] = (startDraft.mock.calls[0] ?? []) as [
    unknown,
    unknown,
    { prompt: string; model: string; output: string } | undefined,
  ]
  return backendInfo ? { prompt: made?.prompt, inputs, model: made?.model, output: made?.output } : { prompt: made?.prompt, inputs }
}

it.each([
  [
    '做同款 starts one with the settings and the inputs the result it shows was made from',
    (m: ReturnType<typeof useEditMode>) => m.sameAs('p'),
    '雪山',
    [{ from: 'q', role: 'reference' }],
  ],
  ['做同款 of another of its results starts one with that result’s', (m: ReturnType<typeof useEditMode>) => m.sameAs('p', 1), '灯塔', []],
])('%s', (_, start, prompt, inputs) => {
  expect(startedFrom(start)).toEqual({ prompt, inputs })
})

const imageReferenceBackend = {
  models: [{ id: 'm', name: 'M', backend: 'local', tiers: ['high'], capabilities: ['text-to-image', 'references'] }],
  backends: [
    {
      id: 'local',
      name: '本机',
      plugin: 'test',
      ready: true,
      offers: { controls: [], loras: [], vaes: [], samplers: [], schedulers: [] },
    },
  ],
  runsOn: {},
}

it('用作参考 starts an image draft with the selected picture as its reference', () => {
  expect(startedFrom((modes) => modes.drawFrom('p'), imageReferenceBackend)).toEqual({
    prompt: '',
    inputs: [{ from: 'p', role: 'reference' }],
    model: 'm',
    output: 'image',
  })
})

it('用作参考 does not silently switch to another compatible image model', () => {
  expect(startedFrom((modes) => modes.drawFrom('p'), imageReferenceBackend, 'other')).toEqual({
    prompt: undefined,
    inputs: undefined,
    model: undefined,
    output: undefined,
  })
})

it.each(['video', 'audio'] as const)('用作参考 cannot silently send %s as an image reference', (kind) => {
  expect(startedFrom((modes) => modes.drawFrom('p'), imageReferenceBackend, 'm', kind)).toEqual({
    prompt: undefined,
    inputs: undefined,
    model: undefined,
    output: undefined,
  })
})

it('图生视频 creates a video draft with the selected picture as its first frame without running it', () => {
  const backend = {
    models: [{ id: 'clip', name: 'Clip', backend: 'local', tiers: ['high'], capabilities: ['image-to-video'] }],
    backends: [
      {
        id: 'local',
        name: '本机',
        plugin: 'test',
        ready: true,
        offers: { controls: [], loras: [], vaes: [], samplers: [], schedulers: [] },
      },
    ],
    runsOn: {},
  }
  expect(startedFrom((modes) => modes.imageToVideo('p'), backend, 'clip')).toEqual({
    prompt: '',
    inputs: [{ from: 'p', role: 'first' }],
    model: 'clip',
    output: 'video',
  })
})

it('图生视频 does not silently switch to a compatible video model', () => {
  const backend = {
    models: [{ id: 'clip', name: 'Clip', backend: 'local', tiers: ['high'], capabilities: ['image-to-video'] }],
    backends: [
      {
        id: 'local',
        name: '本机',
        plugin: 'test',
        ready: true,
        offers: { controls: [], loras: [], vaes: [], samplers: [], schedulers: [] },
      },
    ],
    runsOn: {},
  }
  expect(startedFrom((modes) => modes.imageToVideo('p'), backend)).toEqual({
    prompt: undefined,
    inputs: undefined,
    model: undefined,
    output: undefined,
  })
})

it('图生视频 does not treat an image-only model as a first-frame video model', () => {
  expect(startedFrom((modes) => modes.imageToVideo('p'), imageReferenceBackend)).toEqual({
    prompt: undefined,
    inputs: undefined,
    model: undefined,
    output: undefined,
  })
})

/** A page on `doc`, caught up with the kernel: the canvas's drafts, edit mode and add panel, mounted together as it has them. */
function making(doc: ProjectDocument, backend: object, settings = {}) {
  const session = {
    document: doc,
    rev: 1,
    runs: [],
    backend,
    settings,
    models: { models: [] },
    preferences: { recentAdds: [] },
    contributions: { entries: [] },
    downloads: { downloads: [] },
    principal: { scopes: [] },
    plugins: { plugins: [], problems: [] },
    envs: [],
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const items = new Map<string, Picture>()
  for (const node of Object.values(doc.nodes)) {
    const p = readImage(node)
    if (p) items.set(node.id, { node, p, rect: nodeRect(node, p), frame: undefined })
  }
  const view = new View()
  view.setViewport({ w: 1600, h: 1000 })
  const seen = { store } as {
    store: Store
    edit: ReturnType<typeof useEditMode>
    drafting: DraftState
    adding: ReturnType<typeof useAdding>
  }
  function Probe() {
    const [selection, setSelection] = useState(NOTHING)
    seen.drafting = useDraft({
      store,
      byId: items,
      selection,
      setSelection,
      elsewhere: false,
      compare: () => undefined,
      pulse: () => undefined,
    })
    const { ghost, draftRef, startDraft } = seen.drafting
    seen.edit = useEditMode({
      store,
      view,
      state: useEditing(store, new Map()),
      rootRef: useRef(null),
      itemsRef: useRef(items),
      items: [...items.values()],
      byId: items,
      restOf: (id) => items.get(id)?.rect ?? null,
      solo: null,
      frame: null,
      card: null,
      ghost,
      draftRef,
      still: true,
      depth: true,
      setSelection,
      startDraft,
      steps: new Map(),
    })
    seen.adding = useAdding({
      store,
      view,
      scene: { byId: items },
      startDraft,
      draftRef,
      imageToVideo: seen.edit.imageToVideo,
      drawFrom: seen.edit.drawFrom,
    } as unknown as Parameters<typeof useAdding>[0])
    return null
  }
  mount(<Probe />)
  return seen
}
type Making = ReturnType<typeof making>

/** What a copy is fed and runs with: the text's line into its prompt, how the line joins, and the prompt it runs with. */
interface Copied {
  line?: { node: string; port: string }
  join?: TextMode
  prompt: string
}
const fed = { node: 't', port: TEXT_OUT }
it.each<[string, TextMode | undefined, { prompt: string; ownPrompt?: string }, Copied]>([
  [
    'after its own prompt makes a copy with the same line and join, which runs with its prompt',
    'after',
    { prompt: '猫，水彩', ownPrompt: '猫' },
    { line: fed, join: 'after', prompt: '猫，水彩' },
  ],
  [
    'on an old line, in place of its own prompt, makes a copy with the same old line, which runs with its prompt',
    undefined,
    { prompt: '水彩' },
    { line: fed, prompt: '水彩' },
  ],
  [
    'after its own prompt makes a copy of a result made before it was connected with that result’s prompt and no line',
    'after',
    { prompt: '猫', ownPrompt: '猫' },
    { prompt: '猫' },
  ],
  [
    'after its own prompt makes a copy of a result made with other words of it with that result’s prompt and no line',
    'after',
    { prompt: '猫，油画', ownPrompt: '猫' },
    { prompt: '猫，油画' },
  ],
  [
    'before its own prompt makes a copy of a result made while it joined after with that result’s prompt and no line',
    'before',
    { prompt: '猫，水彩', ownPrompt: '猫' },
    { prompt: '猫，水彩' },
  ],
])('做同款 of a picture a snippet feeds %s', async (_, mode, then, copied) => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: { id: 'c', ids: ['c'] } })
  const offers = { models: [], samplers: [], schedulers: [], capabilities: [], controls: [] }
  const recipe = (prompt: string) => defaultRecipe({ model: 'm', tier: '', width: 512, height: 384, count: 1 }, offers, prompt)
  const made = { recipe: recipe(then.prompt), ...(then.ownPrompt === undefined ? {} : { ownPrompt: then.ownPrompt }), inputs: [], seed: 1 }
  const results = [{ asset: `${'a'.repeat(64)}.png`, width: 4, height: 3, made }]
  const params = { ...picture.params, recipe: recipe('猫'), results, steps: [], outputs: {}, ...(mode && { textMode: mode }) }
  const node = { ...picture, params }
  const text = { id: 't', type: TEXT, position: { x: 0, y: 300 }, params: { name: '提示词片段 1', text: '水彩' } }
  const line = { id: 'e', from: { node: 't', port: TEXT_OUT }, to: { node: 'p', port: PROMPT } }
  const doc: ProjectDocument = { nodes: { p: node, t: text }, edges: { e: line } }
  const page = making(doc, { models: [], backends: [], runsOn: {} })
  await act(async () => page.edit.sameAs('p'))
  await act(() => page.drafting.finishDraft(false))
  // The copy as the kernel holds it once it has made what was sent: a text's line drawn with a join stores it on the copy.
  let copy: NodeRecord | undefined
  const edges: Record<string, EdgeRecord> = {}
  for (const [{ command, args }] of execute.mock.calls) {
    if (command === 'node.create') copy = { id: 'c', type: IMAGE, position: { x: 0, y: 0 }, ...(args as { params: ImageParams }) }
    if (command === 'canvas.paste') {
      const { nodes, edges: lines } = args as {
        nodes: NodeRecord[]
        edges: { from: string; port: string; fromPort: string; mode?: string }[]
      }
      copy = { ...nodes[0]!, id: 'c' }
      for (const { from, port, fromPort, mode } of lines) {
        edges[port] = { id: port, from: { node: from, port: fromPort }, to: { node: 'c', port } }
        if (mode) copy = { ...copy, params: { ...copy.params, textMode: mode } }
      }
    }
  }
  const own = readImage(copy)?.recipe
  if (!copy || !own) throw new Error('no copy')
  const after: ProjectDocument = { nodes: { ...doc.nodes, c: copy }, edges: { ...doc.edges, ...edges } }
  expect({
    line: promptSource(after, 'c')?.edge.from,
    join: storedTextMode(copy),
    prompt: runRecipe(after, 'c', own).prompt,
  }).toEqual(copied)
})

it.each([0, 4294967295])(
  '一模一样 drafts the selected result with its actual seed %i, not the card or the batch’s first seed',
  async (seed) => {
    const recipe = {
      ...shotRecipe,
      prompt: '夜里的海，水彩',
      negative: '白天',
      width: 768,
      height: 512,
      count: 4,
      seed: 42,
      steps: 30,
      cfg: 3,
      shift: 5,
      sampler: 'euler',
    }
    const now = { ...shotRecipe, model: 'another', prompt: '已修改', seed: 999 }
    const results = [
      { asset: `${'a'.repeat(64)}.png`, width: 768, height: 512, made: { recipe, inputs: [], seed } },
      { asset: `${'b'.repeat(64)}.png`, width: 512, height: 384, made: { recipe: now, inputs: [], seed: 81 } },
    ]
    const node = { ...picture, params: { ...picture.params, recipe: now, results, current: 1 } }
    const page = making({ nodes: { p: node }, edges: {} }, imageReferenceBackend)
    const run = vi.spyOn(api, 'run').mockResolvedValue({})
    const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: { id: 'c' } })
    await act(async () => page.edit.sameAs('p', 0, 'fixed'))
    expect(page.drafting.draft?.recipe).toEqual({ ...recipe, seed, count: 1 })
    expect(readImage(page.store.state.doc.nodes.p)?.current).toBe(1)
    expect([execute.mock.calls, run.mock.calls]).toEqual([[], []])
  },
)

it('一模一样 submits a required reference supplied only by the recorded setting when explicitly started', async () => {
  const asset = `${'c'.repeat(64)}.png`
  const cast = [{ entityId: 'lin', revisionId: 'v1', pictures: [asset] }]
  const inputs = [{ node: settingNode('lin'), role: 'reference', asset }]
  const made = { recipe: shotRecipe, inputs, cast, seed: 42 }
  const results = [{ ...picture.params.results[0], made }]
  const node = { ...picture, params: { ...picture.params, recipe: shotRecipe, results } }
  const model = {
    ...imageReferenceBackend.models[0],
    capabilities: ['image-to-image', 'references'],
    imageInputs: { mode: 'references', references: 1 },
  }
  const page = making({ nodes: { p: node, ...linOf(asset) }, edges: {} }, { ...imageReferenceBackend, models: [model] })
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: { id: 'c' } })
  const run = vi.spyOn(api, 'run').mockResolvedValue({})
  await act(async () => page.edit.sameAs('p', 0, 'fixed'))
  expect(run).not.toHaveBeenCalled()
  await act(() => page.drafting.finishDraft(true))
  expect(execute.mock.calls[0]?.[0]).toMatchObject({
    command: 'node.create',
    args: { params: { recipe: { model: 'm', seed: 42 }, cast: [{ entityId: 'lin', revisionId: 'v1' }] } },
  })
  expect(run.mock.calls.map(([ids]) => ids)).toEqual([['c']])
})

it('做同款 starts with a random seed, keeping that of the result it is the same as for its 种子 to offer', async () => {
  const recipe = { ...shotRecipe, seed: null }
  const results = [{ asset: `${'a'.repeat(64)}.png`, width: 4, height: 3, made: { recipe, inputs: [], seed: 1942 } }]
  const node = { ...picture, params: { ...picture.params, recipe, results, steps: [], outputs: {} } }
  const page = making({ nodes: { p: node }, edges: {} }, { models: [], backends: [], runsOn: {} })
  await act(async () => page.edit.sameAs('p'))
  expect(page.drafting.draft).toMatchObject({ recipe: { seed: null }, sameSeed: 1942 })
})

const variant = (m: Making) => m.edit.variant('p', { count: 1, said: { steps: {} } })

/** Starts a new picture with `start` and leaves it as one not run. */
const drafted = (start: (m: Making) => unknown) => (m: Making) => {
  start(m)
  return m.drafting.finishDraft(false)
}
/** Picks input `role` of a video model for card `p` in the add panel, opened by 图生视频 (`video`) or by a wire let go. */
const picked = (role: 'first' | 'last', category?: 'video') => (m: Making) =>
  m.adding.pick(
    { kind: 'add', at: { x: 0, y: 0 }, world: { x: 0, y: 0 }, from: { from: 'output', node: 'p', ...(category && { category }) } },
    { key: role, section: 'models', action: { do: 'picture', output: 'video', model: 'm', role } } as AddRow,
  )
const shotRecipe = defaultRecipe(
  { model: 'm', tier: 'high', width: 512, height: 384, count: 1 },
  { models: [], samplers: [], schedulers: [], capabilities: [], controls: [] },
  '雨夜',
)
const same = { name: '镜头 3', shotId: 's3' }

/** Another version of the same shot was selected when the canvas was last open. Neither opening nor cancelling submits anything. */
async function fromBoard(model: string, ...steps: ((m: Making) => unknown)[]) {
  await madeBy(
    [
      ({ store }) =>
        store.set({
          workspace: 'board',
          focusShot: 's3',
          selected: new Set(['q']),
          principal: { ...store.state.principal, scopes: ['view', 'edit', 'run'] },
          settings: { ...store.state.settings, model },
        }),
      ...steps,
    ],
    '',
    { story: storyOf('s3', '船靠岸', { duration: '7s', held: true }) },
  )
  expect(api.execute).not.toHaveBeenCalled()
  expect(api.run).not.toHaveBeenCalled()
}

const videoDraft = { moves: 'p', inputs: [{ from: 'p', role: 'first' }], recipe: { model: 'm', output: 'video', duration: 7 } }
it('the board opens the shown version as a video draft once, without creating or running a card', async () => {
  await fromBoard(
    'm',
    ({ store }) => {
      videoFromShot(store, 'p')
      expect(store.state).toMatchObject({ workspace: 'canvas', focusShot: 's3', selected: new Set(['p']), showNode: null })
    },
    ({ drafting, adding }) => {
      expect(adding.opened).toBeNull()
      expect(drafting.draft).toMatchObject(videoDraft)
      drafting.cancelDraft()
    },
    ({ store }) => goTo(store, { cards: ['p'], shot: 's3' }),
    ({ drafting }) => expect(drafting.draft).toBeNull(),
  )
})

const chosenVideo = {
  on: 'local',
  recipe: {
    ...shotRecipe,
    model: 'n',
    output: 'video' as const,
    prompt: '',
    negative: '电线',
    width: 768,
    height: 512,
    duration: 8,
    fps: 12,
    seed: 42,
    plugins: { test: { camera: 'pan' } },
  },
  castOut: ['lin'],
}

it('keeps the storyboard’s full video recipe instead of fitting the canvas default to the shot again', async () => {
  await fromBoard(
    'm',
    ({ store }) => videoFromShot(store, 'p', chosenVideo),
    ({ drafting, adding }) => {
      expect(adding.opened).toBeNull()
      expect(drafting.draft).toMatchObject({ moves: 'p', inputs: videoDraft.inputs, castOut: ['lin'] })
      expect(drafting.draft?.recipe).toEqual(chosenVideo.recipe)
      drafting.cancelDraft()
    },
  )
})

it.each<[string, Partial<ImageParams>, boolean]>([
  ['the shot after the video cleared its exclusions', { castOut: ['lin'] }, true],
  ['the shot after the video dropped its own cast', { cast: [] }, true],
  ['the first frame when no settings came from the storyboard', { castOut: ['lin'] }, false],
])('the video draft takes its prompt and reference pictures from %s', async (_, first, restored) => {
  const portrait = `${'8'.repeat(64)}.png`
  await fromBoard(
    'm',
    ({ store }) => {
      const { doc } = store.state
      const source = doc.nodes.p!
      const p = { ...source, params: { ...source.params, ...first } }
      store.set({ doc: { ...doc, nodes: { ...doc.nodes, ...linOf(portrait, 's3'), p } } })
      const { recipe, on } = chosenVideo
      videoFromShot(store, 'p', restored ? { recipe, on } : undefined)
    },
    ({ store, drafting }) => {
      const draft = drafting.draft!
      const doc = withDraft(store.state.doc, draft)
      expect(runRecipe(doc, DRAFT, draft.recipe).prompt).toBe(restored ? '船靠岸。林夏：短发。' : '船靠岸')
      expect(castOf(doc, DRAFT, draft.recipe, store.state.backend).flatMap((member) => member.sent)).toEqual(restored ? [portrait] : [])
      drafting.cancelDraft()
    },
  )
})

it.each(['frame', 'place', 'model', 'tier', 'duration', 'fps'] as const)('refuses a stale video %s on arrival', async (change) => {
  const warning = vi.spyOn(notices, 'toast')
  await fromBoard(
    'm',
    ({ store }) => {
      videoFromShot(store, 'p', chosenVideo)
      expect(store.state.workspace).toBe('canvas')
      const { backend, doc } = store.state
      if (change === 'frame') {
        const results = [{ asset: `${'b'.repeat(64)}.png`, width: 4, height: 3 }]
        const p = { ...picture, params: { ...picture.params, ...same, results } }
        store.set({ doc: { ...doc, nodes: { ...doc.nodes, p } } })
      } else if (change === 'place') store.set({ backend: { ...backend, runsOn: { n: 'other' } } })
      else {
        const models = backend.models.map((model) => {
          if (model.id !== 'n') return model
          if (change === 'model') return { ...model, capabilities: ['text-to-video' as const] }
          if (change === 'tier') return { ...model, tiers: ['turbo'] }
          return { ...model, limits: change === 'duration' ? { durations: [5] } : { fps: [24] } }
        })
        store.set({ backend: { ...backend, models } })
      }
    },
    ({ drafting, adding }) => {
      expect(drafting.draft).toBeNull()
      expect(adding.opened).toBeNull()
      expect(warning).toHaveBeenCalledWith(expect.stringContaining('重新选择'))
    },
  )
})

it.each(['picked', 'cancelled', 'replaced'] as const)('the board asks for a compatible video model: %s', async (how) => {
  await fromBoard(
    'other',
    ({ store }) => videoFromShot(store, 'p'),
    ({ store, drafting, adding }) => {
      expect(drafting.draft).toBeNull()
      const panel = adding.opened
      if (panel?.kind !== 'add') throw new Error('no model chooser')
      expect(panel.from).toEqual({ from: 'output', node: 'p', category: 'video' })
      if (how === 'cancelled') return adding.close()
      if (how === 'replaced') {
        const { doc } = store.state
        const results = [{ asset: `${'b'.repeat(64)}.png`, width: 4, height: 3 }]
        const p = { ...picture, params: { ...picture.params, ...same, results } }
        store.set({ doc: { ...doc, nodes: { ...doc.nodes, p } } })
      }
      adding.pick(panel, {
        key: 'model:m:video:first',
        section: 'models',
        name: 'm · 首帧',
        tile: 'video',
        action: { do: 'picture', output: 'video', model: 'm', role: 'first' },
        about: {},
      })
    },
    ({ drafting, adding }) => {
      expect(adding.opened).toBeNull()
      expect(drafting).toMatchObject({ draft: how === 'picked' ? videoDraft : null })
      if (how === 'picked') drafting.cancelDraft()
    },
  )
})

it.each(['no suitable model', 'another shot opened', 'a previous start is waiting'] as const)(
  'the storyboard cannot start or replace a draft when %s',
  async (reason) => {
    await fromBoard(
      'm',
      ({ store }) => {
        const { backend } = store.state
        if (reason === 'no suitable model') store.set({ backend: { ...backend, models: [] } })
        if (reason === 'another shot opened') store.set({ backend: { ...backend, starting: true } })
        if (reason === 'a previous start is waiting') store.set({ awaitingStart: { ask: 1, call: 'taken' } })
        videoFromShot(store, 'p')
      },
      ({ store }) => {
        if (reason !== 'another shot opened') return
        goTo(store, { workspace: 'board', shot: 's5' })
        goTo(store, { shot: 's3', cards: ['p'] })
        const { starting: _starting, ...backend } = store.state.backend
        store.set({ backend })
      },
      ({ drafting, adding }) => {
        expect(drafting.draft).toBeNull()
        expect(adding.opened).toBeNull()
      },
    )
  },
)

/** Has 图生视频 of card `p` start on card `id` instead. */
const startingOn = (id: string) => (m: Making) => {
  m.edit.imageToVideo('p')
  m.drafting.feedDraft(id, 'first')
}
it.each<[string, (m: Making) => unknown, { name: string; shotId?: string }]>([
  ['图生视频 shows that shot, under its name', drafted((m) => m.edit.imageToVideo('p')), same],
  ['图生视频 through its panel does too, whichever input is picked', drafted(picked('last', 'video')), same],
  ['变体 does too', variant, same],
  ['对比 with another model does too', (m) => m.drafting.runModels('p', [{ model: 'n', tier: 'high' }]), same],
  [
    '参数网格 shows that shot, each cell under its values',
    (m) => createSweep(m.store, 'p', [{ row: 0, col: 0, name: 'CFG 5', recipe: shotRecipe }], '网格', () => false),
    { name: 'CFG 5', shotId: 's3' },
  ],
  ['图生视频 given another picture of the shot to start on does too', drafted(startingOn('q')), same],
  [
    '图生视频 whose line is taken off and drawn again does too',
    drafted((m) => {
      m.edit.imageToVideo('p')
      m.drafting.changeDraft((d) => ({ ...d, inputs: [] }))
      m.drafting.feedDraft('p', 'first')
    }),
    same,
  ],
  ['图生视频 given 镜头 5 to start on shows that shot instead', drafted(startingOn('r')), { name: '镜头 5', shotId: 's5' }],
  [
    '图生视频 changed to make a picture is of no shot',
    drafted((m) => {
      m.edit.imageToVideo('p')
      m.drafting.changeDraft((d) => ({ ...d, recipe: { ...d.recipe, output: 'image' } }))
    }),
    { name: '未命名' },
  ],
  ['用作参考 is of no shot', drafted((m) => m.edit.drawFrom('p')), { name: '未命名' }],
  ['做同款 is of no shot', drafted((m) => m.edit.sameAs('p')), { name: '雨夜' }],
  ['a wire let go on empty canvas is of no shot', drafted(picked('first')), { name: '未命名' }],
])('what is made from a shot’s card by %s', async (_, make, expected) => {
  expect((await madeBy(make, '雨夜')).map(({ name, shotId }) => ({ name, shotId }))).toEqual([expected])
})

it.each<[string, (m: Making) => unknown, unknown]>([
  ['what 图生视频 makes of the picture it shows', drafted((m) => m.edit.imageToVideo('p')), ['new']],
  ['what 图生视频 makes of that through its panel', drafted(picked('last', 'video')), ['new']],
  ['nothing 图生视频 makes of another picture of it', drafted(startingOn('q')), []],
  ['nothing 变体 makes', variant, []],
])('from then on a shot shows %s', async (_, make, use) => {
  await madeBy(make, '')
  expect(vi.mocked(api.execute).mock.calls.flatMap(([{ args }]) => (args as { use?: unknown[] }).use ?? [])).toEqual(use)
})

it.each<[string, (m: Making) => unknown, string]>([
  ['图生视频 follows it too', drafted((m) => m.edit.imageToVideo('p')), ''],
  ['变体 follows it too', variant, ''],
  [
    'a cell of 参数网格 for other words has them as its own',
    (m) => createSweep(m.store, 'p', [{ row: 0, col: 0, name: '1', recipe: { ...shotRecipe, prompt: '船离岸' } }], '网格', () => false),
    '船离岸',
  ],
  ['做同款, of no shot, has what the shot says as its own', drafted((m) => m.edit.sameAs('p')), '船靠岸'],
])('of a card that follows its shot, %s', async (_, make, prompt) => {
  expect((await madeBy(make, '')).map((p) => p.recipe?.prompt)).toEqual([prompt])
})

it.each<[string, (m: Making) => unknown, object]>([
  ['做同款, as its own, and leaves what she looks like to her', drafted((m) => m.edit.sameAs('p')), { cast: ['lin'], prompt: '船靠岸' }],
  ['图生视频, by the shot', drafted((m) => m.edit.imageToVideo('p')), { shot: 's3', prompt: '' }],
  ['变体, by the shot', variant, { shot: 's3', prompt: '' }],
])('of a card with 林夏 of its shot, she stays with %s', async (_, make, kept) => {
  const story = { ...storyOf('s3', '船靠岸'), ...linOf(`${'8'.repeat(64)}.png`, 's3') }
  const [p] = await madeBy(make, '', { story })
  const found = { cast: p?.cast?.map((ref) => ref.entityId), shot: p?.shotId, prompt: p?.recipe?.prompt }
  expect(JSON.parse(JSON.stringify(found))).toEqual(kept)
})

it('a cell of 参数网格 of a card with 林夏 leaves to her what she adds to its words', async () => {
  const story = { ...storyOf('s3', '船靠岸'), ...linOf(undefined, 's3') }
  const cell = { ...shotRecipe, prompt: '船靠岸。林夏：短发。', negative: '眼镜', cfg: 9 }
  const [p] = await madeBy((m) => createSweep(m.store, 'p', [{ row: 0, col: 0, name: '1', recipe: cell }], '网格', () => false), '', {
    story,
  })
  expect(p?.recipe).toMatchObject({ prompt: '', negative: '', cfg: 9 })
})

it('对比 weighs what another model would make of a card that follows its shot with the words of the shot', async () => {
  await madeBy((m) => m.drafting.runModels('p', [{ model: 'n', tier: 'high' }]), '')
  expect(vi.mocked(api.run).mock.calls[0]).toMatchObject([['p'], { planned: [{ on: 'p', recipe: { model: 'n', prompt: '船靠岸' } }] }])
})

it.each<[string, ((m: Making) => unknown)[]]>([
  ['变体', [variant]],
  [
    '生成 with a model picked in 对比',
    [(m) => m.drafting.setPicks({ p: [{ model: 'n', tier: 'high' }] }), (m) => m.drafting.runPicture('p')],
  ],
])('what %s makes of a card whose shot was taken out says what that said last', async (_, steps) => {
  expect((await madeBy(steps, '船靠岸', { story: storyOf('s4', ''), followed: '船离岸' })).map((p) => p.recipe?.prompt)).toEqual(['船靠岸'])
})

/**
 * The cards that `make`, one step after another, makes on a canvas with card `p` of 镜头 3, whose own prompt is `prompt`.
 * The shot says 船靠岸 in the storyboard unless there is another `story`; `followed` is what it said when `p` was made.
 */
async function madeBy(
  make: ((m: Making) => unknown) | ((m: Making) => unknown)[],
  prompt: string,
  { story = storyOf('s3', '船靠岸'), followed }: { story?: Record<string, NodeRecord>; followed?: string } = {},
): Promise<ImageParams[]> {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: { id: 'c', ids: ['c', 'd'] } })
  vi.spyOn(api, 'run').mockResolvedValue({})
  vi.spyOn(api, 'savePreferences').mockResolvedValue(undefined as never)
  const made = prompt ? { recipe: shotRecipe, inputs: [], seed: 1, ...(followed && { followed }) } : undefined
  const results = [{ ...picture.params.results[0], ...(made && { made }) }]
  const nodes: Record<string, NodeRecord> = {
    p: { ...picture, params: { ...picture.params, ...same, recipe: { ...shotRecipe, prompt }, results } },
    ...story,
    q: { ...picture, id: 'q', position: { x: 0, y: 900 }, params: { ...picture.params, ...same } },
    r: { ...picture, id: 'r', position: { x: 900, y: 900 }, params: { ...picture.params, name: '镜头 5', shotId: 's5' } },
  }
  const capabilities = ['text-to-image', 'references', 'text-to-video', 'image-to-video', 'last-frame']
  const offers = { controls: [], loras: [], vaes: [], samplers: [], schedulers: [] }
  const backend = {
    models: ['m', 'n'].map((id) => ({ id, name: id, backend: 'local', tiers: ['high'], capabilities })),
    backends: [{ id: 'local', name: '本机', plugin: 'test', ready: true, offers }],
    runsOn: {},
  }
  const page = making({ nodes, edges: {} }, backend, { model: 'm', tier: 'high', width: 512, height: 384, count: 1 })
  for (const step of [make].flat()) await act(async () => step(page))
  return execute.mock.calls.flatMap(([{ command, args }]) => {
    const { params, nodes } = args as { params: object; nodes: NodeRecord[] }
    if (command === 'node.create') return [params]
    return command === 'canvas.paste' ? nodes.filter((n) => n.type === IMAGE).map((n) => n.params) : []
  }) as ImageParams[]
}
