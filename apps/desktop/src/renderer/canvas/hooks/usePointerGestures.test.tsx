import { IMAGE } from '@picreation/kernel/shared/image'
import { NOTE } from '@picreation/kernel/shared/text'
import { act } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../../bridge'
import { mount } from '../../fakeDom'
import type { Store } from '../../store'
import { toast } from '../../toast'
import { View } from '../view'
import { useGesture, usePointerGestures } from './usePointerGestures'
import { NOTHING, type Scene } from './useScene'

// The page's modules read the window and location at import. React checks the window for a focused iframe on each
// commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

vi.mock(import('../../toast'), async (original) => ({ ...(await original()), toast: vi.fn() }))

/** The frames asked for and not yet drawn; `frame()` draws them. */
let frames: (() => void)[] = []
const frame = () => act(() => frames.splice(0).forEach((draw) => draw()))
beforeEach(() => {
  frames = []
  vi.stubGlobal('requestAnimationFrame', (draw: () => void) => frames.push(draw))
  vi.stubGlobal('cancelAnimationFrame', (n: number) => {
    if (n) frames[n - 1] = () => undefined
  })
})

type Input = Parameters<typeof usePointerGestures>[0]
type Handlers = ReturnType<typeof usePointerGestures>

/** The canvas's pointer handling with pictures where `query` finds them, counting how often it renders. */
function canvas(query: () => string[] = () => [], tool: 'select' | 'pan' = 'select', more: Partial<Input> = {}) {
  const view = new View()
  const said = { renders: 0, selections: [] as ReadonlySet<string>[], edges: [] as (string | null)[] }
  let handlers: Handlers | undefined
  const input: Omit<Input, 'state'> = {
    store: { state: { principal: { scopes: ['view', 'edit'] }, preferences: {}, tool } } as unknown as Store,
    view,
    doc: { nodes: {}, edges: {} },
    rootRef: { current: null },
    local: (e) => ({ x: e.clientX, y: e.clientY }),
    projects: { shown: false } as Input['projects'],
    placed: { rectOf: () => null, restOf: () => null, lift: () => undefined, leave: () => undefined, away: () => [] },
    space: { current: false },
    editingRef: { current: null },
    draftRef: { current: null },
    finishDraft: async () => undefined,
    pickingForDraft: () => false,
    startDraft: () => undefined,
    enterEdit: () => undefined,
    focus: () => undefined,
    putDown: () => false,
    wireAt: () => null,
    contextMenu: () => undefined,
    wireDropped: () => undefined,
    portClicked: () => undefined,
    scene: { items: [], cards: [], frames: [], hidden: new Map(), index: { query }, selected: NOTHING } as unknown as Scene,
    setSelection: (ids) => said.selections.push(ids),
    setEdgeSelected: (id) => said.edges.push(id),
    landing: () => ({ target: null, choose: false, zone: 'reference' }),
    connect: () => undefined,
    dragOut: { armDragOut: () => false, releaseDragSource: () => undefined },
    ...more,
  }
  function Probe() {
    said.renders++
    handlers = usePointerGestures({ ...input, state: useGesture() })
    return null
  }
  mount(<Probe />)
  const prevented: string[] = []
  /**
   * Sends a press, move or release at `x`, `y` over `on`: the selector what is under the pointer matches, if any; or the
   * elements it is in, by selector, with what each `getAttribute` gives, which a list of selectors finds by any of them.
   */
  const send = (
    type: 'onPointerDown' | 'onPointerMove' | 'onPointerUp',
    x: number,
    y: number,
    button = 0,
    t = 0,
    on?: [string, string] | Record<string, string>,
  ) =>
    act(() =>
      handlers?.[type]({
        target: {
          closest: (selector: string) => {
            if (Array.isArray(on)) return on[0] === selector ? { getAttribute: () => on[1] } : null
            const hit = selector
              .split(',')
              .map((one) => one.trim())
              .find((one) => on && one in on)
            return hit === undefined ? null : { getAttribute: () => on?.[hit] }
          },
        },
        button,
        pointerType: 'mouse',
        pointerId: 1,
        isPrimary: true,
        clientX: x,
        clientY: y,
        timeStamp: t,
        preventDefault: () => prevented.push(type),
      } as unknown as React.PointerEvent),
    )
  /** Double-clicks at `x`, `y` on an element that matches the selectors `on` says, with what each `getAttribute` gives. */
  const doubleClick = (x: number, y: number, on: Record<string, string>) => {
    const target = { closest: (selector: string) => (selector in on ? { getAttribute: () => on[selector] } : null) }
    Object.assign(document, { elementFromPoint: () => target })
    act(() => handlers?.onDoubleClick({ clientX: x, clientY: y, target } as unknown as React.MouseEvent))
  }
  return { view, said, send, doubleClick, prevented }
}

it.each([
  ['a left drag beside it, which pans nothing', 0, { x: 0, y: 0 }],
  ['a drag with the right button, which pans', 2, { x: 50, y: 40 }],
])('a picture edited with a mask tool in hand takes %s', (_, button, moved) => {
  const editing = { node: 'p', step: 's', held: false } as unknown as NonNullable<Input['editingRef']['current']>
  const store = {
    state: { principal: { scopes: ['view', 'edit'] }, preferences: {}, tool: 'edit', focus: { mask: true } },
  } as unknown as Store
  const { view, send } = canvas(() => [], 'select', { store, editingRef: { current: editing } })
  send('onPointerDown', 0, 0, button)
  send('onPointerMove', 50, 40, button, 16)
  send('onPointerUp', 50, 40, button, 32)
  expect({ x: view.camera.x, y: view.camera.y }).toEqual(moved)
})

it('a pan of 300 moves renders the canvas only as it starts and ends, and moves the camera all the way', () => {
  const { view, said, send } = canvas()
  send('onPointerDown', 0, 0, 2)
  const started = said.renders
  for (let i = 1; i <= 300; i++) send('onPointerMove', i, 2 * i, 2, i * 4)
  expect(said.renders).toBe(started)
  send('onPointerUp', 300, 600, 2, 1300)
  expect(said.renders).toBe(started + 1)
  expect(view.camera).toMatchObject({ x: 300, y: 600 })
})

it('a box dragged over pictures selects at most once a frame, and not again while it holds the same pictures', () => {
  let held = ['a']
  const { said, send } = canvas(() => held)
  send('onPointerDown', 0, 0)
  const before = said.selections.length
  for (let i = 1; i <= 20; i++) send('onPointerMove', i, i)
  frame()
  for (let i = 21; i <= 40; i++) send('onPointerMove', i, i)
  frame()
  held = ['a', 'b']
  send('onPointerMove', 50, 50)
  frame()
  expect(said.selections.slice(before).map((ids) => [...ids])).toEqual([['a'], ['a', 'b']])
})

it('with the pan tool picked, a left drag over pictures pans instead of boxing them in', () => {
  const { view, said, send } = canvas(() => ['a'], 'pan')
  send('onPointerDown', 0, 0)
  for (let i = 1; i <= 20; i++) send('onPointerMove', 5 * i, 3 * i, 0, i * 4)
  frame()
  send('onPointerUp', 100, 60, 0, 1000)
  expect(said.selections.some((ids) => ids.has('a'))).toBe(false)
  expect(view.camera).toMatchObject({ x: 100, y: 60 })
})

it('a wire drawn out of a port renders the canvas only when the port it would land on changes', () => {
  const landing = (_: string, at: { x: number }) =>
    at.x < 100 ? { target: null, choose: false, zone: 'reference' as const } : { target: 'b', choose: false, zone: 'init' as const }
  const { said, send } = canvas(() => [], 'select', { landing })
  send('onPointerDown', 0, 0, 0, 0, ['[data-port]', 'a'])
  const started = said.renders
  for (let i = 1; i <= 150; i++) send('onPointerMove', i, i)
  expect(said.renders).toBe(started + 1)
})

it('a press on a wire, which no element stands for, selects that wire', () => {
  const { said, send } = canvas(() => [], 'select', { wireAt: (at) => (at.x === 40 ? 'e1' : null) })
  send('onPointerDown', 40, 10)
  expect(said.edges.at(-1)).toBe('e1')
})

it.each([
  ['let go where it was pressed opens the right-click menu there', 2, 2, [{ x: 40, y: 10 }]],
  ['dragged pans and opens none', 2, 30, []],
  ['of the left button opens none', 0, 2, []],
])('a press %s', (_, button, to, menus) => {
  const opened: { x: number; y: number }[] = []
  const { send } = canvas(() => [], 'select', { contextMenu: (at) => opened.push(at) })
  Object.assign(document, { elementFromPoint: () => null })
  send('onPointerDown', 40, 10, button)
  send('onPointerMove', 40 + to, 10, button, 10)
  send('onPointerUp', 40 + to, 10, button, 20)
  expect(opened).toEqual(menus)
})

it('a middle-button pan cancels primary-selection paste on release without intercepting a text field', () => {
  const { send, prevented } = canvas()
  send('onPointerDown', 5, 10, 1)
  send('onPointerMove', 50, 30, 1)
  send('onPointerUp', 50, 30, 1)
  send('onPointerDown', 30, 30, 1, 1, { textarea: '' })
  send('onPointerUp', 30, 30, 1, 2, { textarea: '' })
  expect(prevented).toEqual(['onPointerDown', 'onPointerUp'])
})

it.each([
  ['picking a card for one of its ports, pans and keeps it', true, 0, { x: 60, y: 30 }],
  ['otherwise, finishes it where the canvas is', false, 1, { x: 0, y: 0 }],
])('a middle-button drag while a new picture is written, %s', (_, picking, finished, camera) => {
  let finishes = 0
  const { view, send } = canvas(() => [], 'select', {
    draftRef: { current: {} },
    pickingForDraft: () => picking,
    finishDraft: async () => void finishes++,
  })
  send('onPointerDown', 0, 0, 1)
  send('onPointerMove', 60, 30, 1, 10)
  send('onPointerUp', 60, 30, 1, 20)
  expect({ finishes, camera: { x: view.camera.x, y: view.camera.y } }).toEqual({ finishes: finished, camera })
})

it('a line drawn from a port while a new picture is written keeps that picture and lands on its port', () => {
  let finishes = 0
  const linked: [string, string, string][] = []
  const { send } = canvas(() => [], 'select', {
    draftRef: { current: {} },
    finishDraft: async () => void finishes++,
    landing: () => ({ target: 'draft', choose: false, zone: 'reference' }),
    connect: (from, to, role) => linked.push([from, to, role]),
  })
  send('onPointerDown', 0, 0, 0, 0, ['[data-port]', 'a'])
  send('onPointerMove', 200, 0)
  send('onPointerUp', 200, 0)
  expect({ finishes, linked }).toEqual({ finishes: 0, linked: [['a', 'draft', 'reference']] })
})

it('a line let go on empty canvas while a new picture is written finishes that picture before asking what to add', async () => {
  const said: string[] = []
  const { send } = canvas(() => [], 'select', {
    draftRef: { current: {} },
    finishDraft: async () => void said.push('finished'),
    startDraft: () => said.push('started'),
    wireDropped: () => said.push('asked'),
  })
  send('onPointerDown', 0, 0, 0, 0, ['[data-port]', 'a'])
  send('onPointerMove', 200, 0)
  send('onPointerUp', 200, 0)
  await act(async () => undefined)
  expect(said).toEqual(['finished', 'asked'])
})

it('a wire let go on empty canvas asks what to add there instead of starting a picture', () => {
  const dropped: [number, string][] = []
  const drafts: unknown[] = []
  const { send } = canvas(() => [], 'select', {
    wireDropped: (at, from) => dropped.push([at.x, from]),
    startDraft: (at) => drafts.push(at),
  })
  send('onPointerDown', 0, 0, 0, 0, ['[data-port]', 'a'])
  send('onPointerMove', 200, 0)
  send('onPointerUp', 200, 0)
  expect(dropped).toEqual([[200, 'a']])
  expect(drafts).toEqual([])
})

it.each([
  ['let go where it was pressed is a click on its port', 2, [['b', 'reference']], []],
  ['dragged off into empty canvas takes its line away', 200, [], [['edge.disconnect', { id: 'e' }]]],
])('a connected 参考 port pressed and %s', async (_, x, clicked, sent) => {
  const ports: [string, string][] = []
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  execute.mockClear()
  const { send } = canvas(() => [], 'select', {
    doc: { nodes: {}, edges: { e: { id: 'e', from: { node: 'a', port: 'image' }, to: { node: 'b', port: 'reference' } } } },
    portClicked: (node, role) => ports.push([node, role]),
  })
  send('onPointerDown', 0, 0, 0, 0, ['[data-edge-end]', 'e'])
  send('onPointerMove', x, 0)
  send('onPointerUp', x, 0)
  await act(async () => undefined)
  expect({ clicked: ports, sent: execute.mock.calls.map(([r]) => [r.command, r.args]) }).toEqual({ clicked, sent })
})

it.each([
  ['let go without moving leaves it alone selected', 0, [['a']]],
  ['dragged keeps the whole selection, which it moves', 40, []],
])('a press on one card of a wider selection %s', (_, to, after) => {
  const two = new Set(['a', 'b'])
  const scene = { items: [], cards: [], frames: [], hidden: new Map(), index: { query: () => [] }, selected: two }
  const { said, send } = canvas(() => [], 'select', {
    scene: { ...scene, byId: new Map(), cardById: new Map(), frameById: new Map(), membersOfFrame: () => [] } as unknown as Scene,
  })
  send('onPointerDown', 40, 10, 0, 0, { '[data-node]': 'a' })
  send('onPointerMove', 40 + to, 10, 0, 10)
  send('onPointerUp', 40 + to, 10, 0, 20)
  expect(said.selections.slice(1).map((ids) => [...ids])).toEqual(after)
})

describe('a frame’s name, its handle', () => {
  const frame = { frameById: new Map([['f', {}]]), membersOfFrame: () => [] }
  const scene = { items: [], cards: [], frames: [], hidden: new Map(), index: { query: () => [] }, selected: NOTHING, ...frame }
  const named = { '.frame-name': '', '[data-frame]': 'f' }

  it('selects the frame when pressed', () => {
    const { said, send } = canvas(() => [], 'select', { scene: scene as unknown as Scene })
    send('onPointerDown', 40, 10, 0, 0, named)
    expect(said.selections.map((ids) => [...ids])).toEqual([['f']])
  })

  it('asks to rename the frame when double-clicked', () => {
    const set = vi.fn()
    const { doubleClick } = canvas(() => [], 'select', {
      store: { state: { principal: { scopes: ['view', 'edit'] }, preferences: {}, tool: 'select' }, set } as unknown as Store,
    })
    doubleClick(40, 10, named)
    expect(set.mock.calls).toEqual([[{ renameNode: 'f' }]])
  })
})

it.each([
  ['on its media looks into it', { '[data-node]': 'a', '.card2d-media': '' }, { focused: ['a'], edited: [] }],
  ['elsewhere on its card edits it', { '[data-node]': 'a' }, { focused: [], edited: ['a'] }],
])('a double-click on a picture %s', (_, on, after) => {
  const done = { focused: [] as string[], edited: [] as string[] }
  const picture = {
    id: 'a',
    type: IMAGE,
    position: { x: 0, y: 0 },
    params: { name: '灯塔', recipe: null, results: [], current: 0, size: 320 },
  }
  const { doubleClick } = canvas(() => [], 'select', {
    doc: { nodes: { a: picture }, edges: {} } as unknown as Input['doc'],
    focus: (id) => done.focused.push(id),
    enterEdit: (id) => done.edited.push(id),
  })
  doubleClick(40, 10, on)
  expect(done).toEqual(after)
})

it.each([
  ['starts a new picture', null, 1],
  ['leaves the new picture still there, which the kernel did not make, as it is', {}, 0],
])('a double-click on empty canvas %s', (_, draft, started) => {
  const startDraft = vi.fn()
  canvas(() => [], 'select', { draftRef: { current: draft as Input['draftRef']['current'] }, startDraft }).doubleClick(40, 10, {})
  expect(startDraft).toHaveBeenCalledTimes(started)
})

/** A note on the canvas, whose name a double-click renames as a picture's. */
const note = { id: 'n', type: NOTE, position: { x: 0, y: 0 }, params: { name: '便签 1', text: '' } }

it('a double-click on a note’s name asks to rename it, as on a picture’s', () => {
  const set = vi.fn()
  const { doubleClick } = canvas(() => [], 'select', {
    store: { state: { principal: { scopes: ['view', 'edit'] }, preferences: {}, tool: 'select' }, set } as unknown as Store,
    doc: { nodes: { n: note }, edges: {} } as unknown as Input['doc'],
  })
  doubleClick(40, 10, { '[data-node]': 'n', '.card2d-name': '' })
  expect(set.mock.calls).toEqual([[{ renameNode: 'n' }]])
})

it.each([
  ['on the empty canvas', {}],
  ['on a picture', { '[data-node]': 'a' }],
  ['on a frame’s name', { '.frame-name': '', '[data-frame]': 'f' }],
  ['on a note’s name', { '[data-node]': 'n', '.card2d-name': '' }],
])('a double-click %s of a project shared to be looked at only changes nothing and says to ask its owner', (_, on) => {
  vi.mocked(toast).mockClear()
  const done = { asked: [] as unknown[], drafted: 0, edited: 0 }
  const picture = {
    id: 'a',
    type: IMAGE,
    position: { x: 0, y: 0 },
    params: { name: '灯塔', recipe: null, results: [], current: 0, size: 320 },
  }
  const { doubleClick } = canvas(() => [], 'select', {
    store: {
      state: { principal: { scopes: ['view'] }, preferences: {}, tool: 'select' },
      set: (patch: unknown) => done.asked.push(patch),
    } as unknown as Store,
    doc: { nodes: { a: picture, n: note }, edges: {} } as unknown as Input['doc'],
    startDraft: () => void done.drafted++,
    enterEdit: () => void done.edited++,
  })
  doubleClick(40, 10, on)
  expect({ ...done, said: vi.mocked(toast).mock.calls.map(([text]) => text) }).toEqual({
    asked: [],
    drafted: 0,
    edited: 0,
    said: ['仅查看：向所有者申请编辑'],
  })
})

it('a double-click on a picture’s media looks into it on a page that may only look too', () => {
  const focused: string[] = []
  const picture = {
    id: 'a',
    type: IMAGE,
    position: { x: 0, y: 0 },
    params: { name: '灯塔', recipe: null, results: [], current: 0, size: 320 },
  }
  const { doubleClick } = canvas(() => [], 'select', {
    store: { state: { principal: { scopes: ['view'] }, preferences: {}, tool: 'select' } } as unknown as Store,
    doc: { nodes: { a: picture }, edges: {} } as unknown as Input['doc'],
    focus: (id) => focused.push(id),
  })
  doubleClick(40, 10, { '[data-node]': 'a', '.card2d-media': '' })
  expect(focused).toEqual(['a'])
})

it.each([
  ['opens an island while the open project is the page’s to change', ['view', 'edit', 'own'], 'island', { opened: 1, made: 0 }],
  ['opens an island while the open project is only to look at', ['view', 'own'], 'island', { opened: 1, made: 0 }],
  ['makes a project on the sky while the open project is only to look at', ['view', 'own'], 'sky', { opened: 0, made: 1 }],
  ['makes none on the sky for a page whose person may not make one', ['view', 'edit'], 'sky', { opened: 0, made: 0 }],
] as const)('a double-click in the library %s', (_, scopes, on, asked) => {
  const projects = {
    shown: true,
    islands: [{ project: { dir: '/a' } }],
    open: vi.fn(),
    create: vi.fn(),
    creates: (scopes as readonly string[]).includes('own'),
  }
  const { doubleClick } = canvas(() => [], 'select', {
    store: { state: { principal: { scopes }, preferences: {}, tool: 'select' } } as unknown as Store,
    projects: projects as unknown as Input['projects'],
  })
  doubleClick(40, 10, on === 'island' ? { '[data-island]': '/a' } : {})
  expect({ opened: projects.open.mock.calls.length, made: projects.create.mock.calls.length }).toEqual(asked)
})

it('the named area under the pointer at release decides the input even without another pointer move', () => {
  const picked: string[] = []
  const { send } = canvas(() => [], 'select', {
    landing: (_, at) => ({ target: 'b', zone: at.y > 150 ? 'last' : 'first', choose: at.y === 150 }),
    connect: (_, __, role) => picked.push(role),
  })
  send('onPointerDown', 0, 0, 0, 0, ['[data-port]', 'a'])
  send('onPointerMove', 120, 150)
  send('onPointerUp', 120, 200)
  expect(picked).toEqual(['last'])
})

it('a press beside the cards of the 3D view puts down the one chosen, and the next lays the picture flat', () => {
  let chosen = true
  const { view, send } = canvas(undefined, undefined, { putDown: () => chosen && !(chosen = false) })
  view.setOpen({ node: 'p', depth: 1 })
  const closing = () => {
    send('onPointerDown', 5, 5)
    return !!view.open?.closing || view.open === null
  }
  expect([closing(), closing()]).toEqual([false, true])
})
