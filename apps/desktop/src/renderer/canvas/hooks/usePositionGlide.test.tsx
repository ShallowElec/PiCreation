import { act, useMemo, useRef } from 'react'
import { beforeEach, expect, it, vi } from 'vitest'
import { mount } from '../../fakeDom'
import type { Rect } from '../camera'
import { View } from '../view'
import { usePositionGlide, type PositionGlide } from './usePositionGlide'

// The page's modules read the window and location at import. React checks the window for a focused iframe on each
// commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
// Starlight draws on a canvas of its own over the window, which the fake DOM has no body for.
vi.mock('../../sparkle', () => ({ sparkleTrail: () => undefined }))

/** The frames asked for and not yet drawn; `frames(n)` draws n of them, 50 ms apart. */
let asked: ((now: number) => void)[] = []
let clock = 0
const frames = (n: number) =>
  act(() => {
    for (let i = 0; i < n; i++) asked.splice(0).forEach((draw) => draw((clock += 50)))
  })
beforeEach(() => {
  asked = []
  clock = performance.now()
  vi.stubGlobal('requestAnimationFrame', (draw: (now: number) => void) => asked.push(draw))
  vi.stubGlobal('cancelAnimationFrame', (n: number) => {
    if (n) asked[n - 1] = () => undefined
  })
})

/** An element of the world as the glide reads and writes it, marked with `data-*` attributes `dataset`. */
interface Drawn {
  dataset: Record<string, string>
  style: { translate: string }
}
const element = (dataset: Record<string, string>): Drawn => ({ dataset, style: { translate: '' } })

const A: Rect = { x: 0, y: 0, w: 100, h: 100 }
const B: Rect = { x: 300, y: 0, w: 100, h: 100 }

const laidOut = (b: Rect) => ({
  byId: new Map([
    ['a', { rect: A }],
    ['b', { rect: b }],
  ]),
  frameById: new Map(),
  cardById: new Map(),
})

/**
 * Pictures `a` and `b`, drawn where React has them, counting how often they render and how often the wires are told
 * something moved, with what the last render drew as away; `land(b)` renders them again with the document having `b` at
 * `b`, and with `anew` each render from then on lays them out anew. `edit(b)` opens
 * `b` on its page, with the document having it at `b`.
 */
function world() {
  const view = new View()
  const gesture: { current: Parameters<typeof usePositionGlide>[1]['current'] } = { current: null }
  const drawn = { a: element({ node: 'a' }), b: element({ node: 'b' }) }
  const root = { querySelectorAll: () => [drawn.a, drawn.b] }
  const said = { renders: 0, moved: 0, away: [] as string[] }
  let placed: PositionGlide | undefined
  function Probe({ b, anew, edited }: { b: Rect; anew?: boolean; edited?: string | null }) {
    said.renders++
    const kept = useMemo(() => laidOut(b), [b])
    const world = useRef(root as unknown as HTMLElement)
    placed = usePositionGlide(view, gesture, anew ? laidOut(b) : kept, world, () => said.moved++, edited)
    said.away = placed.away()
    return null
  }
  const { show } = mount(<Probe b={B} />)
  return {
    gesture,
    drawn,
    said,
    placed: () => placed!,
    land: (b: Rect, anew = false) => show(<Probe b={b} anew={anew} />),
    edit: (b: Rect) => show(<Probe b={b} edited="b" />),
  }
}

it('a dragged picture follows the drag without rendering the canvas, telling the wires of each frame', () => {
  const { gesture, drawn, said, placed } = world()
  gesture.current = { kind: 'move', ids: ['b'], delta: { x: 0, y: 0 } }
  act(() => placed().lift(['b']))
  const rendered = said.renders
  gesture.current.delta = { x: 40, y: 30 }
  frames(20)
  expect(said.renders).toBe(rendered)
  expect(drawn.b.style.translate).toBe('40px 30px')
  expect(drawn.a.style.translate).toBe('')
  expect(said.moved).toBeGreaterThan(0)
})

it.each([
  ['', false],
  [', though each render lays the canvas out anew', true],
])('a picture moved again as it glides is drawn on its way until it arrives%s', (_, anew) => {
  const { drawn, said, land } = world()
  const seen = () => ({ away: said.away, shifted: drawn.b.style.translate !== '' })
  const before = said.renders
  land({ ...B, x: 900 }, anew)
  // Once for the move, and once more to draw what glides out of view.
  expect([seen(), said.renders - before]).toEqual([{ away: ['b'], shifted: true }, 2])
  frames(1)
  land({ ...B, y: 900 }, anew)
  expect([seen(), said.renders - before]).toEqual([{ away: ['b'], shifted: true }, 3])
  frames(40)
  land({ ...B, y: 900 }, anew)
  expect(seen()).toEqual({ away: [], shifted: false })
})

it.each([
  ['', false],
  [', though it was gliding as its page opened', true],
])('the picture being edited is drawn at once where the document has it, as the camera keeps it still%s', (_, gliding) => {
  const { drawn, placed, land, edit } = world()
  if (gliding) {
    land({ ...B, x: 600 })
    frames(1)
  }
  edit({ ...B, x: 900 })
  expect([placed().away(), drawn.b.style.translate]).toEqual([[], ''])
})

it('once the document has a dropped picture where it was let go, it keeps no shift of its own', () => {
  const { gesture, drawn, placed, land } = world()
  gesture.current = { kind: 'move', ids: ['b'], delta: { x: 0, y: 0 } }
  act(() => placed().lift(['b']))
  gesture.current.delta = { x: 40, y: 30 }
  frames(20)
  gesture.current = null
  const moved = { ...B, x: 340, y: 30 }
  placed().leave('b', moved)
  frames(2)
  land(moved)
  frames(2)
  expect(drawn.b.style.translate).toBe('')
})
