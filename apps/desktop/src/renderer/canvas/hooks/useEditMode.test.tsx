import type { Session } from '@picreation/kernel/shared/api'
import { IMAGE, nodeRect, readImage } from '@picreation/kernel/shared/image'
import { act, useRef } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mount } from '../../fakeDom'
import { Store } from '../../store'
import type { Picture } from '../layers/NodesLayer'
import { focusState } from '../focus'
import { View } from '../view'
import { useEditing, useEditMode } from './useEditMode'

// The page's modules read the window and location at import. React checks the window for a focused iframe on each
// commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, innerWidth: 1600 })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

/** The frames asked for and not yet drawn; `frames(n)` draws n of them, 50 ms apart on the page's clock. */
let asked: ((now: number) => void)[] = []
let clock = 0
const frames = (n: number) =>
  act(() => {
    for (let i = 0; i < n; i++) asked.splice(0).forEach((draw) => draw((clock += 50)))
  })
beforeEach(() => {
  asked = []
  clock = 0
  vi.spyOn(performance, 'now').mockImplementation(() => clock)
  vi.stubGlobal('requestAnimationFrame', (draw: (now: number) => void) => asked.push(draw))
  vi.stubGlobal('cancelAnimationFrame', (n: number) => {
    if (n) asked[n - 1] = () => undefined
  })
  vi.stubGlobal('matchMedia', () => ({ matches: false }))
})
afterEach(() => vi.restoreAllMocks())

const node = {
  id: 'p',
  type: IMAGE,
  position: { x: 400, y: 300 },
  params: { name: '灯塔', recipe: null, results: [{ asset: `${'a'.repeat(64)}.png`, width: 4, height: 3 }], current: 0, size: 320 },
}

/** Picture `p` on the 2D canvas, with the canvas's camera somewhere of its own; what its edit mode does. */
function canvas() {
  const p = readImage(node)
  if (!p) throw new Error('not a picture')
  const item: Picture = { node, p, rect: nodeRect(node, p), frame: undefined }
  const items = new Map([['p', item]])
  const store = new Store({ runs: [], preferences: { canvas2d: true, depthView: true } } as unknown as Session, { state: 'idle' })
  const view = new View()
  view.setViewport({ w: 1600, h: 1000 })
  view.setCamera({ x: -100, y: 50, z: 0.7 })
  const edit: { current: ReturnType<typeof useEditMode> | null } = { current: null }
  const state: { current: ReturnType<typeof useEditing> | null } = { current: null }
  function Probe() {
    state.current = useEditing()
    edit.current = useEditMode({
      store,
      view,
      state: state.current,
      rootRef: useRef(null),
      itemsRef: useRef(items),
      items: [item],
      byId: items,
      solo: null,
      ghost: null,
      still: true,
      setSelection: () => undefined,
      startDraft: () => undefined,
      steps: new Map(),
    })
    return null
  }
  mount(<Probe />)
  const modes = () => {
    if (!edit.current) throw new Error('not mounted')
    return edit.current
  }
  /** The focus view the canvas holds now, with `p` selected on its own. */
  const held = () => focusState(view.open?.node ?? null, state.current?.editing ?? null, 'p')
  return { view, modes, held }
}

it.each([
  ['once the focus view is open again', 20],
  ['while the camera is still on its way back into it', 3],
])(
  'E in a focus view flattens it into the editor, Esc goes back into the focus view, and Esc again %s lands on the canvas where it was',
  (_, between) => {
    const { view, modes } = canvas()
    const before = view.camera
    act(() => modes().openDepth('p'))
    frames(20)
    act(() => void modes().enterEdit('p'))
    frames(20)
    const editing = { open: view.open, moved: view.camera !== before }
    act(() => modes().exitEdit())
    frames(between)
    const focused = view.open?.node
    act(() => view.closeDepth())
    frames(20)
    expect({ editing, focused, open: view.open, after: view.camera }).toEqual({
      editing: { open: null, moved: true },
      focused: 'p',
      open: null,
      after: before,
    })
  },
)

it('a focus view flattened into the editor stays built with its groups out, so Esc after the flatten slides them back', () => {
  const { modes, held } = canvas()
  act(() => modes().openDepth('p'))
  frames(20)
  act(() => void modes().enterEdit('p'))
  frames(2)
  const flattening = held()
  frames(20)
  const editing = held()
  act(() => modes().exitEdit())
  expect({ flattening, editing, back: held() }).toEqual({
    flattening: { id: 'p', open: true, leaving: true },
    editing: { id: 'p', open: false, leaving: true },
    back: { id: 'p', open: true, leaving: false },
  })
})
