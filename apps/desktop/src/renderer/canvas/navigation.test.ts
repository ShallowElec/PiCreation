import type { Outcome } from '@picreation/core'
import type { Session } from '@picreation/kernel/shared/api'
import type { Declined } from '@picreation/kernel/shared/calls/document'
import { createElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'
import type { Camera, Rect } from './camera'
import { intersects, orderGroups } from './geometry'
import { EDITS_WAIT_MS, HISTORY_LIMIT, keepInView, Navigation, SETTLE_MS, useKeepGrowingInView, type NavigableView } from './navigation'

// React checks the window for a focused iframe on each commit, and `act` warns unless told it runs in a test. The store
// reads the page's location at import.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
})

/**
 * A view which records what it was asked to do. Its glides land at once, or with `later` stop halfway until `land()`,
 * a new glide ending the one before as the real view's do.
 */
function fakeView({ later = false } = {}) {
  const listeners = new Set<() => void>()
  const emit = () => listeners.forEach((l) => l())
  let landing: ((arrived: boolean) => void) | null = null
  let heading: Camera | null = null
  const view = {
    camera: { x: 0, y: 0, z: 1 } as Camera,
    /** As the real view's: where the glide under way is going, else the camera. */
    get heading(): Camera {
      return heading ?? view.camera
    },
    viewport: { w: 1000, h: 800 },
    insets: { bottomRight: { w: 0, h: 0 }, inspector: false as boolean, left: 0 },
    pulses: [] as string[],
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    fly(target: Camera) {
      if (!later) {
        view.camera = target
        emit()
        return Promise.resolve(true)
      }
      landing?.(false)
      const from = view.camera
      view.camera = { x: (from.x + target.x) / 2, y: (from.y + target.y) / 2, z: (from.z + target.z) / 2 }
      emit()
      heading = target
      return new Promise<boolean>((resolve) => {
        landing = (arrived) => {
          landing = null
          heading = null
          if (arrived) {
            view.camera = target
            emit()
          }
          resolve(arrived)
        }
      })
    },
    land() {
      landing?.(true)
    },
    pulse(id: string) {
      view.pulses.push(id)
      emit()
    },
    /** The user moving the camera, which takes over from a glide. */
    move(camera: Camera) {
      landing?.(false)
      view.camera = camera
      emit()
    },
  } satisfies NavigableView & Record<string, unknown>
  return view
}

/** Where the middle of the window is in the world. */
const middle = (view: ReturnType<typeof fakeView>) => ({
  x: (view.viewport.w / 2 - view.camera.x) / view.camera.z,
  y: (view.viewport.h / 2 - view.camera.y) / view.camera.z,
})

const inside = (r: Rect, p: { x: number; y: number }) => p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h

function setup(o: { later?: boolean } = {}) {
  const view = fakeView(o)
  const nav = new Navigation(view)
  nav.setScope('project')
  return { view, nav }
}

const A: Rect = { x: 0, y: 0, w: 400, h: 300 }
const B: Rect = { x: 3000, y: 0, w: 400, h: 300 }
const C: Rect = { x: 0, y: 3000, w: 400, h: 300 }

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

// The window is 1000 px wide, so the inspector rests at its right, from x 664 (inspectorRest).
it.each<[string, boolean, { inspector?: boolean }, Camera]>([
  ['left of the inspector while it is open', true, {}, { x: 132, y: 250, z: 1 }],
  ['left of an inspector that opens once there', false, { inspector: true }, { x: 132, y: 250, z: 1 }],
  ['in the middle of the whole window with no inspector', false, {}, { x: 300, y: 250, z: 1 }],
])('a fit shows what it goes to %s', (_, open, o, camera) => {
  const { view, nav } = setup()
  view.insets.inspector = open
  nav.goTo(A, o)
  expect(view.camera).toEqual(camera)
})

it.each<[string, Rect, number]>([
  ['beside what floats over the canvas', { x: 500, y: 0, w: 300, h: 600 }, 250],
  ['in the middle where the room beside it would leave it a speck', { x: 40, y: 0, w: 930, h: 780 }, 500],
])('a fit shows what it goes to %s', (_, off, middleOf) => {
  const { view, nav } = setup()
  nav.goTo(A, { off })
  expect(view.camera.x + (A.w / 2) * view.camera.z).toBe(middleOf)
})

it.each<[string, Rect]>([
  ['a wide board shows above the open minimap', { x: 0, y: 0, w: 1600, h: 1000 }],
  ['a tall board shows left of the open minimap', { x: 0, y: 0, w: 1300, h: 1120 }],
])('%s, clear of it and the zoom pill under it', (_, board) => {
  const { view, nav } = setup()
  // The minimap with the zoom pill under it in the bottom-right corner, 256 × 200 px.
  view.insets.bottomRight = { w: 256, h: 200 }
  nav.goTo(board)
  const { x, y, z } = view.camera
  const shown = { x, y, w: board.w * z, h: board.h * z }
  const corner = { x: 1000 - 256, y: 800 - 200, w: 256, h: 200 }
  expect(intersects(shown, corner)).toBe(false)
})

it('a board the fit keeps clear of the open minimap is shown in the middle of the room, as without it', () => {
  const { view, nav } = setup()
  view.insets.bottomRight = { w: 256, h: 200 }
  const board = { x: 0, y: 0, w: 400, h: 300 }
  nav.goTo(board)
  const { x, y, z } = view.camera
  expect({ x: Math.round(x + (board.w * z) / 2), y: Math.round(y + (board.h * z) / 2) }).toEqual({ x: 500, y: 400 })
})

it('a fit beside what floats over the minimap’s corner gives that corner no second room', () => {
  const [bare, mapped] = [0, 256].map((w) => {
    const { view, nav } = setup()
    view.insets.bottomRight = { w, h: w && 200 }
    nav.goTo({ x: 0, y: 0, w: 400, h: 900 }, { off: { x: 568, y: 0, w: 432, h: 736 } })
    return view.camera
  })
  expect(mapped).toEqual(bare)
})

it('a fit of a card in a narrow window, whose inspector is a sheet over the bottom, fills half the room above the sheet', () => {
  const { view, nav } = setup()
  view.viewport = { w: 860, h: 600 }
  view.insets.inspector = true
  const card = { x: 0, y: 0, w: 320, h: 420 }
  nav.goTo(card, { maxZoom: 2 })
  // The sheet covers the bottom 45%, from y 330 (inspectorRest): padding takes at most half of the 330 px above it.
  const { y, z } = view.camera
  expect({ z: Number(z.toFixed(3)), clear: y + card.h * z <= 330 }).toEqual({ z: Number((165 / 420).toFixed(3)), clear: true })
})

it('a fit whose padding a short window cuts short shows what it goes to right of the tool rail, its ports too', () => {
  const { view, nav } = setup()
  // 240 px high: the padding is cut to a quarter of that, 60 px, which would leave the card's left under the rail.
  view.viewport = { w: 1000, h: 240 }
  const wide = { x: 0, y: 0, w: 1600, h: 200 }
  nav.goTo(wide)
  expect(view.camera.x + wide.x * view.camera.z).toBeGreaterThanOrEqual(96)
})

it('a fit shows what it goes to right of a panel open at the left edge', () => {
  const { view, nav } = setup()
  view.insets.left = 460
  nav.goTo(A)
  const z = view.camera.z
  expect({ left: view.camera.x + A.x * z, right: view.camera.x + (A.x + A.w) * z }).toEqual({ left: 580, right: 880 })
})

it('a fit of everything shows the whole of a frame that reaches past its cards', async () => {
  const { view, nav } = setup()
  const frame = { x: -200, y: -200, w: 1400, h: 900 }
  nav.places = { all: () => [A], selected: () => [], groups: () => [frame] }
  nav.fitAll()
  await vi.advanceTimersByTimeAsync(0)
  // The frame's edges on screen, in the 1000 × 800 window.
  const { x, y, z } = view.camera
  const [left, top, right, foot] = [x + frame.x * z, y + frame.y * z, x + (frame.x + frame.w) * z, y + (frame.y + frame.h) * z]
  expect(left >= 0 && top >= 0 && right <= 1000 && foot <= 800).toBe(true)
})

it('a text grown 100 px past the room’s foot moves the camera up by 100, at the same zoom', () => {
  const camera = { x: 40, y: -300, z: 1.5 }
  const room = { x: 64, y: 56, w: 1528, h: 936 }
  expect(keepInView(camera, { x: 600, y: 800, w: 320, h: 292 }, room)).toEqual({ x: 40, y: -400, z: 1.5 })
})

it('while a text is written in, only a new height brings its foot back into the room', () => {
  const room = { x: 0, y: 0, w: 1000, h: 800 }
  const view = {
    camera: { x: 0, y: 0, z: 1 } as Camera,
    setCamera(camera: Camera) {
      view.camera = camera
    },
  }
  /** The canvas with text t1 written in to `h` so far, its foot drawn at `foot` on screen. */
  const Writing = ({ growing, foot }: { growing: { id: string; h: number }; foot: number }) => {
    useKeepGrowingInView(
      view,
      growing,
      () => ({ x: 100, y: foot - growing.h, w: 320, h: growing.h }),
      () => room,
    )
    return null
  }
  const grown = { id: 't1', h: 200 }
  const page = mount(createElement(Writing, { growing: grown, foot: 900 }))
  const pulled = view.camera
  // The person pans its foot out of the room below; its words reaching the document as the field is left draw it again.
  view.camera = { x: 0, y: -600, z: 1 }
  page.show(createElement(Writing, { growing: grown, foot: 1400 }))
  const left = view.camera
  page.show(createElement(Writing, { growing: { id: 't1', h: 220 }, foot: 1420 }))
  expect([pulled, left, view.camera]).toEqual([
    { x: 0, y: -100, z: 1 },
    { x: 0, y: -600, z: 1 },
    { x: 0, y: -1220, z: 1 },
  ])
})

// The search panel reaches to x 444; a hit is shown with 200 px round it and the inspector opening, 336 px wide.
it.each<[string, number, number, boolean]>([
  ['right of the panel with less padding in a 1280 px window', 1280, 0.78125, true],
  ['right of the panel at half size, where it still reads, in a 1100 px window', 1100, 0.5, true],
  ['over the panel rather than at under half size in a 900 px window', 900, 0.88125, false],
])('a fit by a left panel stays readable: %s', (_, w, z, clear) => {
  const { view, nav } = setup()
  view.viewport = { w, h: 800 }
  view.insets.left = 444
  nav.goTo({ x: 0, y: 0, w: 320, h: 200 }, { pad: 200, maxZoom: 1.5, inspector: true })
  expect(view.camera.z).toBeCloseTo(z)
  expect(view.camera.x >= 444).toBe(clear)
})

describe('a fit while the page’s own move of picture p from A to B is on its way', () => {
  /** Answers the move, as the kernel does before it broadcasts the change. */
  let answer: (outcome: Outcome | Declined) => void = () => {}

  /**
   * A page whose picture p is at A, and a navigation that fits what the page's copy of the document holds, as the
   * canvas's. Its modules are loaded afresh, as a page's are: the commands it sent before are another page's.
   */
  async function page() {
    vi.resetModules()
    const [{ api }, { Store }, { move }] = await Promise.all([import('../bridge'), import('../store'), import('../actions/commands')])
    vi.spyOn(api, 'execute').mockImplementation(() => new Promise((resolve) => (answer = resolve)))
    const at = (r: Rect) => ({ id: 'p', type: 'image', position: { x: r.x, y: r.y }, params: {} })
    const session = { document: { nodes: { p: at(A) }, edges: {} }, rev: 0, runs: [] }
    const store = new Store(session as unknown as Session, { state: 'idle' })
    const view = fakeView()
    const nav = new Navigation(view, () => store.settled())
    nav.setScope('project')
    nav.places = {
      all: () => Object.values(store.state.doc.nodes).map((n) => ({ ...n.position, w: A.w, h: A.h })),
      selected: () => [],
      groups: () => [],
    }
    const moved = () =>
      store.update({
        broadcast: { rev: 1, actor: 'user', command: 'node.move', changes: [{ table: 'nodes', id: 'p', after: at(B) }] },
        history: {},
      })
    void move(store, [{ id: 'p', position: { x: B.x, y: B.y } }])
    return { view, nav, moved }
  }

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('fits where the move puts the picture, once it lands', async () => {
    const { view, nav, moved } = await page()
    nav.fitAll()
    answer({ ok: true, result: null, rev: 1 })
    await vi.advanceTimersByTimeAsync(0)
    moved()
    await vi.advanceTimersByTimeAsync(0)
    expect(inside(B, middle(view))).toBe(true)
  })

  it.each<[string, () => void, number]>([
    ['refused, at once', () => answer({ ok: false, code: 'declined', message: '', rev: 0 }), 0],
    ['never answered, after the wait', () => {}, EDITS_WAIT_MS],
  ])('fits the document as it is when the move is %s', async (_, end, ms) => {
    const { view, nav } = await page()
    nav.fitAll()
    end()
    await vi.advanceTimersByTimeAsync(ms)
    expect(inside(A, middle(view))).toBe(true)
  })
})

describe('camera history', () => {
  type Step = 'jumpB' | 'jumpC' | 'pan' | 'nudge' | 'zoom' | 'back' | 'forward' | 'settle' | 'land'
  // A pan moves the camera 700 px right of A, which brings the window's middle round here.
  const places = { A, B, C, panned: { x: 850, y: 100, w: 100, h: 100 } }
  it.each<[string, Step[], keyof typeof places, boolean, boolean]>([
    ['a jump can be gone back from', ['jumpB', 'back'], 'A', false, true],
    ['and forward to again', ['jumpB', 'back', 'forward'], 'B', true, false],
    ['a pan that settles is a stop', ['pan', 'settle', 'jumpB', 'back'], 'panned', true, true],
    ['a pan that has not settled yet still counts for Back', ['pan', 'back'], 'A', false, true],
    ['a nudge is not a stop', ['nudge', 'settle', 'jumpB', 'back'], 'A', false, true],
    ['a zoom by half again is a stop', ['zoom', 'settle', 'back'], 'A', false, true],
    ['a jump after going back drops the way forward', ['jumpB', 'back', 'jumpC'], 'C', true, false],
    ['a settled pan after going back drops the way forward', ['jumpB', 'back', 'pan', 'settle'], 'panned', true, false],
    ['Back at the first stop stays', ['jumpB', 'back', 'back'], 'A', false, true],
  ])('%s', async (_, steps, where, canBack, canForward) => {
    const { view, nav } = setup()
    nav.goTo(A)
    const atA = { ...view.camera }
    const panned = { ...atA, x: atA.x - 700 }
    for (const step of steps) {
      if (step === 'jumpB') nav.goTo(B)
      if (step === 'jumpC') nav.goTo(C)
      if (step === 'pan') view.move(panned)
      if (step === 'nudge') view.move({ ...view.camera, x: view.camera.x - 100 })
      if (step === 'zoom') view.move({ ...view.camera, z: view.camera.z * 1.6 })
      if (step === 'back') nav.back()
      if (step === 'forward') nav.forward()
      if (step === 'settle') vi.advanceTimersByTime(SETTLE_MS)
      await Promise.resolve()
    }
    expect(inside(places[where], middle(view))).toBe(true)
    expect(nav.canBack).toBe(canBack)
    expect(nav.canForward).toBe(canForward)
  })

  it.each<[string, Step[], keyof typeof places, boolean, boolean]>([
    ['Back during the glide goes to the stop before', ['jumpB', 'back'], 'A', false, true],
    ['two Backs during glides go back two stops and keep Forward', ['jumpB', 'land', 'jumpC', 'land', 'back', 'back'], 'A', false, true],
    ['a jump during the glide goes on from where the glide was going', ['jumpB', 'jumpC', 'land', 'back'], 'B', true, true],
    ['a pan that takes over from the glide counts for Back', ['jumpB', 'pan', 'back'], 'B', true, true],
  ])('%s', async (_, steps, where, canBack, canForward) => {
    const { view, nav } = setup({ later: true })
    nav.goTo(A)
    view.land()
    await Promise.resolve()
    for (const step of steps) {
      if (step === 'jumpB') nav.goTo(B)
      if (step === 'jumpC') nav.goTo(C)
      if (step === 'pan') view.move({ x: -4000, y: -4000, z: 1 })
      if (step === 'back') nav.back()
      if (step === 'land') view.land()
      await Promise.resolve()
    }
    view.land()
    expect(inside(places[where], middle(view))).toBe(true)
    expect(nav.canBack).toBe(canBack)
    expect(nav.canForward).toBe(canForward)
  })

  it('a pan still moving is not a stop until the view has been still for a while', () => {
    const { view, nav } = setup()
    nav.goTo(A)
    view.move({ ...view.camera, x: view.camera.x - 700 })
    vi.advanceTimersByTime(SETTLE_MS - 100)
    view.move({ ...view.camera, x: view.camera.x - 10 })
    vi.advanceTimersByTime(SETTLE_MS - 100)
    expect(nav.canBack).toBe(false)
    vi.advanceTimersByTime(100)
    expect(nav.canBack).toBe(true)
  })

  it(`keeps the last ${HISTORY_LIMIT} stops`, () => {
    const { nav } = setup()
    for (let i = 0; i < HISTORY_LIMIT + 10; i++) nav.goTo({ x: i * 5000, y: 0, w: 400, h: 300 })
    let backs = 0
    while (nav.canBack) {
      nav.back()
      backs++
    }
    expect(backs).toBe(HISTORY_LIMIT - 1)
  })

  it('starts again for another project', () => {
    const { nav } = setup()
    nav.goTo(A)
    nav.goTo(B)
    expect(nav.canBack).toBe(true)
    nav.setScope('another')
    expect([nav.canBack, nav.canForward]).toEqual([false, false])
  })

  it('brings a saved view back at the camera it was saved at, from anywhere', () => {
    const { view, nav } = setup()
    view.move({ x: -730, y: 215, z: 2.5 })
    const saved = nav.here()
    const camera = { ...view.camera }
    view.move({ x: 9000, y: -9000, z: 0.1 })
    nav.show(saved)
    expect(view.camera.z).toBeCloseTo(camera.z)
    expect(view.camera.x).toBeCloseTo(camera.x)
    expect(view.camera.y).toBeCloseTo(camera.y)
  })

  it.each([
    ['once the camera is there', (view: ReturnType<typeof fakeView>) => view.land(), 1],
    ['not when the user takes over on the way', (view: ReturnType<typeof fakeView>) => view.move({ x: 50, y: 50, z: 1 }), 0],
  ])('calls back %s', async (_, then, calls) => {
    const { view, nav } = setup({ later: true })
    const arrived = vi.fn()
    nav.goTo(B, { arrived })
    then(view)
    await Promise.resolve()
    expect(arrived).toHaveBeenCalledTimes(calls)
  })

  it('pulses the target once the camera is there', async () => {
    const { view, nav } = setup()
    nav.goTo(B, { pulse: 'b' })
    await Promise.resolve()
    expect(view.pulses).toEqual(['b'])
    expect(inside(B, middle(view))).toBe(true)
  })
})

describe('orderGroups', () => {
  const r = (x: number, y: number, h = 300): Rect => ({ x, y, w: 400, h })
  it.each<[string, Rect[], Rect[]]>([
    ['left to right in a row', [r(900, 0), r(0, 0)], [r(0, 0), r(900, 0)]],
    ['rows from the top', [r(0, 1000), r(900, 0)], [r(900, 0), r(0, 1000)]],
    ['a frame a little lower is in the same row', [r(900, 0), r(0, 140)], [r(0, 140), r(900, 0)]],
    ['a frame lower than half the height starts a row', [r(900, 0), r(0, 160)], [r(900, 0), r(0, 160)]],
    ['a short frame sets the tolerance', [r(900, 0, 100), r(0, 60, 300)], [r(900, 0, 100), r(0, 60, 300)]],
  ])('reads %s', (_, frames, order) => {
    expect(orderGroups(frames)).toEqual(order)
  })
})

describe('group', () => {
  const frames = [A, B, C]
  it.each<[string, Rect, 1 | -1, Rect]>([
    ['next from the first', A, 1, B],
    ['round from the last to the first', C, 1, A],
    ['previous from the first is the last', A, -1, C],
  ])('goes %s', (_, from, dir, to) => {
    const { view, nav } = setup()
    nav.places = { all: () => frames, selected: () => [], groups: () => frames }
    nav.goTo(from)
    nav.group(dir)
    expect(inside(to, middle(view))).toBe(true)
  })

  it('pressed again during its glide, goes on from the frame being flown to', async () => {
    const { view, nav } = setup({ later: true })
    nav.places = { all: () => frames, selected: () => [], groups: () => frames }
    nav.goTo(A)
    view.land()
    await Promise.resolve()
    // Halfway from A to B the window's middle is in no frame, as near A as B.
    nav.group(1)
    nav.group(1)
    view.land()
    expect(inside(C, middle(view))).toBe(true)
  })

  it('goes from outside every frame to the nearest', () => {
    const { view, nav } = setup()
    nav.places = { all: () => frames, selected: () => [], groups: () => frames }
    nav.goTo({ x: 2400, y: 100, w: 100, h: 100 })
    nav.group(1)
    expect(inside(B, middle(view))).toBe(true)
  })

  it('does nothing with no frames', () => {
    const { view, nav } = setup()
    nav.goTo(A)
    const before = { ...view.camera }
    nav.group(1)
    expect(view.camera).toEqual(before)
  })
})
