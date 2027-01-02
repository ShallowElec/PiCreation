import type { Session } from '@picreation/kernel/shared/api'
import { IMAGE } from '@picreation/kernel/shared/image'
import { TEXT } from '@picreation/kernel/shared/text'
import { act } from 'react'
import { expect, it, vi } from 'vitest'
import { mount } from '../../fakeDom'
import { setMotion } from '../../motion'
import { Store, useStore, type State } from '../../store'
import type { Camera, Rect } from '../camera'
import { Navigation, type NavigableView } from '../navigation'
import { View } from '../view'
import { useScene } from './useScene'
import { useKeepSelection, useSelection, useShowNode } from './useShowNode'

// The page's modules read the window and location at import. React checks the window for a focused iframe on each
// commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const RECT: Rect = { x: 0, y: 0, w: 400, h: 300 }

/** A page that may edit a project of pictures `cards`, by the shot each is for, if any. */
const page = (cards: Record<string, string | undefined> = {}) => {
  const params = { name: '灯塔', recipe: null, results: [], current: 0, size: 320 }
  const nodes = Object.fromEntries(
    Object.entries(cards).map(([id, shotId], i) => [
      id,
      { id, type: IMAGE, position: { x: 400 * i, y: 0 }, params: { ...params, ...(shotId && { shotId }) } },
    ]),
  )
  const session = {
    project: { name: 'Sea', dir: '/projects/sea' },
    document: { nodes, edges: {} },
    runs: [],
    contributions: { entries: [] },
    downloads: { downloads: [] },
    preferences: { keys: {} },
    principal: { scopes: ['view', 'edit'] },
  }
  return new Store(session as unknown as Session, { state: 'idle' })
}

// The window is 1000 px wide, so an open inspector rests at its right, from x 664 (inspectorRest).
it.each([
  ['a text lands in the middle of the whole window', 'text', false, 500],
  ['a text lands in the middle of the whole window, though a picture selected before has the inspector open', 'text', true, 500],
  ['a picture lands left of the inspector it opens', 'picture', false, 332],
])('a search hit for %s', (_, hit, open, middle) => {
  const store = page()
  const view = {
    camera: { x: 0, y: 0, z: 1 } as Camera,
    // Its glides land at once.
    get heading(): Camera {
      return view.camera
    },
    viewport: { w: 1000, h: 800 },
    insets: { bottomRight: { w: 0, h: 0 }, inspector: open, left: 0 },
    subscribe: () => () => undefined,
    fly(target: Camera) {
      view.camera = target
      return Promise.resolve(true)
    },
    pulse: () => undefined,
  } satisfies NavigableView
  const navigation = new Navigation(view)
  navigation.setScope('project')
  const byId = new Map(hit === 'picture' ? [[hit, { rect: RECT }]] : [])
  const cardById = new Map(hit === 'text' ? [[hit, { rect: RECT }]] : [])
  function Probe() {
    useShowNode({
      store,
      rootRef: { current: null },
      navigation,
      byId,
      cardById,
      setSelection: () => undefined,
      uncover: () => undefined,
      inspectorShown: true,
    })
    return null
  }
  mount(<Probe />)
  act(() => store.set({ showNode: hit }))
  expect(view.camera.x + (RECT.x + RECT.w / 2) * view.camera.z).toBe(middle)
})

it.each([
  ['a card is asked for', 'n1', 1],
  ['one that is gone is', 'gone', 0],
])('what covers the canvas is taken away as %s, so many times: %#', (_, asked, times) => {
  const store = page()
  const navigation = new Navigation(new View())
  navigation.setScope('project')
  const uncover = vi.fn()
  const [byId, cardById] = [new Map([['n1', { rect: RECT }]]), new Map()]
  function Probe() {
    useShowNode({
      store,
      rootRef: { current: null },
      navigation,
      byId,
      cardById,
      setSelection: () => undefined,
      uncover,
      inspectorShown: false,
    })
    return null
  }
  mount(<Probe />)
  act(() => store.set({ showNode: asked }))
  expect(uncover).toHaveBeenCalledTimes(times)
})

const NONE = new Map<string, never>()
/** Pictures `a` and `b` of no shot, and `c`, never made, and `d` of shot s5, on a page, and the canvas as far as its selection goes. */
function selecting() {
  // The camera cuts to where it flies, on a frame that comes as soon as the page lets go.
  setMotion({ motion: 'off', still: [] })
  vi.stubGlobal('requestAnimationFrame', (draw: (now: number) => void) => {
    queueMicrotask(() => draw(0))
    return 1
  })
  const store = page({ a: undefined, b: undefined, c: 's5', d: 's5' })
  Object.assign(store.state.doc.nodes['d']!.params, { results: [{ asset: `${'d'.repeat(64)}.png`, width: 4, height: 3 }] })
  const view = new View()
  view.setViewport({ w: 1600, h: 1000 })
  const navigation = new Navigation(view)
  navigation.setScope('project')
  let setSelected: (ids: ReadonlySet<string>) => void = () => undefined
  function Canvas({ draftShot }: { draftShot?: string }) {
    const [selection, setSelection] = useSelection(store)
    const { doc, added } = useStore(store, (s) => s)
    const { selected, byId, cardById } = useScene(doc, null, selection, view, NONE, added)
    useKeepSelection(store, selected, byId, draftShot)
    useShowNode({
      store,
      rootRef: { current: null },
      navigation,
      byId,
      cardById,
      setSelection,
      uncover: () => undefined,
      inspectorShown: true,
    })
    setSelected = setSelection
    return null
  }
  return { store, Canvas, select: (...ids: string[]) => act(() => setSelected(new Set(ids))) }
}

it.each<[string, string[], Partial<State>, string[], string[]]>([
  ['what was selected still is, less a card deleted meanwhile', ['a', 'b'], {}, ['a'], ['a']],
  ['a card another page asks for is selected once the camera is there, and none before', ['a'], { showNode: 'c' }, [], ['c']],
  ['nor is one of the shot that page was at', ['a'], { showNode: 'a', focusShot: 's5' }, [], ['a']],
  ['the card that shows the shot another page was at is selected instead', ['a'], { focusShot: 's5' }, ['d'], ['d']],
  ['another card of that shot still is', ['c'], { focusShot: 's5' }, ['c'], ['c']],
  ['nothing is where that shot has no card', ['a'], { focusShot: 's6' }, [], []],
])('back on the canvas, %s', async (_, left, asked, opens, then) => {
  const { store, Canvas, select } = selecting()
  const shown = mount(<Canvas />)
  select(...left)
  shown.show(null)
  const { b: _deleted, ...nodes } = store.state.doc.nodes
  store.set({ doc: { nodes, edges: {} }, ...asked })
  shown.show(<Canvas />)
  const first = [...store.state.selected]
  await shown.settle()
  expect([first, [...store.state.selected]]).toEqual([opens, then])
})

it('the shot stays selected while its video draft takes the keys and after it is cancelled', () => {
  const { store, Canvas, select } = selecting()
  const page = mount(<Canvas />)
  select('d')
  page.show(<Canvas draftShot="s5" />)
  select()
  expect(store.state.focusShot).toBe('s5')
  page.show(<Canvas />)
  expect(store.state.focusShot).toBe('s5')
  select('a')
  expect(store.state.focusShot).toBeNull()
})

it('a text selected as it is added is there for commands only once the kernel has made it', () => {
  const { store, Canvas, select } = selecting()
  mount(<Canvas />)
  const text = { id: 'k', type: TEXT, position: { x: 0, y: 900 }, params: { name: '提示词片段 1', text: '' } }
  const asks = { command: 'node.create', args: text, id: 'r' }
  act(() => store.set({ added: [{ key: 'k', asks, node: text }] }))
  select('k')
  const before = [...store.state.selected]
  const nodes = { ...store.state.doc.nodes, t: { ...text, id: 't' } }
  act(() => store.set({ doc: { nodes, edges: {} }, added: [{ key: 'k', asks, id: 't' }] }))
  expect([before, [...store.state.selected]]).toEqual([[], ['t']])
})

it.each<[string, string[][], string | null]>([
  ['at the shot of the card selected', [['c']], 's5'],
  ['at the shot of all its cards selected', [['c', 'd']], 's5'],
  ['at no shot when the cards selected are not of one', [['a', 'c']], null],
  ['at no shot once nothing is selected any more', [['c'], []], null],
  ['where they were, a shot with no card, when nothing was selected', [], 's6'],
])('from the canvas, the other pages open %s', (_, selections, shot) => {
  const { store, Canvas, select } = selecting()
  store.set({ focusShot: 's6' })
  mount(<Canvas />)
  for (const ids of selections) select(...ids)
  expect(store.state.focusShot).toBe(shot)
})
