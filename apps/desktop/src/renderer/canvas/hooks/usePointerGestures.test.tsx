import { act } from 'react'
import { beforeEach, expect, it, vi } from 'vitest'
import { mount } from '../../fakeDom'
import type { Store } from '../../store'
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
function canvas(query: () => string[] = () => [], tool: 'select' | 'pan' = 'select', canvas2d = true) {
  const view = new View()
  const said = { renders: 0, selections: [] as ReadonlySet<string>[] }
  let handlers: Handlers | undefined
  const input: Omit<Input, 'state'> = {
    store: { state: { principal: { scopes: ['view', 'edit'] }, preferences: { canvas2d }, tool } } as unknown as Store,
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
    startDraft: () => undefined,
    enterEdit: () => undefined,
    focusLayer: () => undefined,
    scene: { items: [], cards: [], frames: [], hidden: new Map(), index: { query }, selected: NOTHING } as unknown as Scene,
    setSelection: (ids) => said.selections.push(ids),
    setEdgeSelected: () => undefined,
    landing: () => ({ target: null, zone: 'reference' }),
    dragOut: { armDragOut: () => false, releaseDragSource: () => undefined },
  }
  function Probe() {
    said.renders++
    handlers = usePointerGestures({ ...input, state: useGesture() })
    return null
  }
  mount(<Probe />)
  const send = (type: 'onPointerDown' | 'onPointerMove' | 'onPointerUp', x: number, y: number, button = 0, t = 0) =>
    act(() =>
      handlers?.[type]({
        target: { closest: () => null },
        button,
        pointerType: 'mouse',
        pointerId: 1,
        isPrimary: true,
        clientX: x,
        clientY: y,
        timeStamp: t,
        preventDefault: () => undefined,
      } as unknown as React.PointerEvent),
    )
  return { view, said, send }
}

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

it.each([
  ['on the 2D canvas pans instead of boxing them in', true],
  ['on the old canvas, which has no tools, still boxes them in', false],
])('with the pan tool picked, a left drag over pictures %s', (_, canvas2d) => {
  const { view, said, send } = canvas(() => ['a'], 'pan', canvas2d)
  send('onPointerDown', 0, 0)
  for (let i = 1; i <= 20; i++) send('onPointerMove', 5 * i, 3 * i, 0, i * 4)
  frame()
  send('onPointerUp', 100, 60, 0, 1000)
  expect(said.selections.some((ids) => ids.has('a'))).toBe(!canvas2d)
  expect(view.camera).toMatchObject(canvas2d ? { x: 100, y: 60 } : { x: 0, y: 0 })
})
