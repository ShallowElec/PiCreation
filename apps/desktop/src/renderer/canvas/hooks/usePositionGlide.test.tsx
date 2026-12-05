import { act, useMemo, useRef } from 'react'
import { beforeEach, expect, it, vi } from 'vitest'
import { mount } from '../../fakeDom'
import type { Rect } from '../camera'
import { edgeEnd, edgePath } from '../geometry'
import type { Line } from '../layers/EdgesLayer'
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
  children: Drawn[]
  attrs: Record<string, string>
  setAttribute(name: string, value: string): void
}
function element(dataset: Record<string, string>): Drawn {
  const attrs: Record<string, string> = {}
  return { dataset, style: { translate: '' }, children: [], attrs, setAttribute: (name, value) => void (attrs[name] = value) }
}

const A: Rect = { x: 0, y: 0, w: 100, h: 100 }
const B: Rect = { x: 300, y: 0, w: 100, h: 100 }

/**
 * Pictures `a` and `b` with a line from `a` to `b`, drawn where React has them, counting how often they render; `land(b)`
 * renders them again with the document having `b` at `b`.
 */
function world() {
  const view = new View()
  const gesture: { current: Parameters<typeof usePositionGlide>[1]['current'] } = { current: null }
  const drawn = {
    a: element({ node: 'a' }),
    b: element({ node: 'b' }),
    path: element({}),
    line: element({ edge: 'ab' }),
    end: element({ edgeEnd: 'ab' }),
    chip: element({ chip: 'ab' }),
  }
  drawn.line.children.push(drawn.path)
  const root = { querySelectorAll: () => [drawn.a, drawn.b, drawn.line, drawn.end, drawn.chip] }
  const said = { renders: 0 }
  let placed: PositionGlide | undefined
  function Probe({ b }: { b: Rect }) {
    said.renders++
    const lines = useRef<readonly Line[]>([])
    lines.current = [{ id: 'ab', from: 'a', to: 'b', a: A, b, ends: ['a', 'b'], role: 'reference', real: true }]
    const boxes = useMemo(
      () => ({
        byId: new Map([
          ['a', { rect: A }],
          ['b', { rect: b }],
        ]),
        frameById: new Map(),
        cardById: new Map(),
      }),
      [b],
    )
    const world = useRef(root as unknown as HTMLElement)
    placed = usePositionGlide(view, gesture, boxes, world, lines)
    return null
  }
  const { show } = mount(<Probe b={B} />)
  return { gesture, drawn, said, placed: () => placed!, land: (b: Rect) => show(<Probe b={b} />) }
}

it('a dragged picture, and the line, end and tag to it, follow the drag without rendering the canvas', () => {
  const { gesture, drawn, said, placed } = world()
  gesture.current = { kind: 'move', ids: ['b'], delta: { x: 0, y: 0 } }
  act(() => placed().lift(['b']))
  const rendered = said.renders
  gesture.current.delta = { x: 40, y: 30 }
  frames(20)
  const moved = { ...B, x: 340, y: 30 }
  expect(said.renders).toBe(rendered)
  expect(drawn.b.style.translate).toBe('40px 30px')
  expect(drawn.a.style.translate).toBe('')
  expect(drawn.path.attrs.d).toBe(edgePath(A, moved, 'reference'))
  const end = edgeEnd(moved, 'reference')
  expect([drawn.end.attrs.cx, drawn.end.attrs.cy]).toEqual([String(end.x), String(end.y)])
  // The tag sits halfway along the line: half as far as its end went.
  expect(drawn.chip.style.translate).toBe('20px 15px')
})

it('once the document has a dropped picture where it was let go, it and its line keep no shift of their own', () => {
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
  expect(drawn.chip.style.translate).toBe('')
  expect(drawn.path.attrs.d).toBe(edgePath(A, moved, 'reference'))
  const end = edgeEnd(moved, 'reference')
  expect([drawn.end.attrs.cx, drawn.end.attrs.cy]).toEqual([String(end.x), String(end.y)])
})
