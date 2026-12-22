import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ViewCommand } from '@picreation/kernel/shared/view'
import { FOCUS_SWING } from './flight'
import { SETTLE_MS } from './navigation'
import { onViewCommand, REPORT_GAP_MS, reportOf, reporter, type CommandTargets, type Reporter } from './viewReport'

// The store, which the channel's hook reads, reads the page's window and location at import.
vi.hoisted(() => {
  vi.stubGlobal('window', {})
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
})

const FRAME_MS = 16

let sent: number[]
let report: Reporter

beforeEach(() => {
  vi.useFakeTimers()
  sent = []
  report = reporter(() => sent.push(Date.now()))
})

afterEach(() => {
  report.stop()
  vi.useRealTimers()
})

/** Calls `each` once a frame for `ms`. */
function frames(ms: number, each: () => void): void {
  for (let t = 0; t < ms; t += FRAME_MS) {
    each()
    vi.advanceTimersByTime(FRAME_MS)
  }
}

describe('reporter', () => {
  it('reports nothing during a pan and once when the camera has stood still', () => {
    const start = Date.now()
    frames(3000, report.moved)
    expect(sent).toEqual([])
    vi.advanceTimersByTime(SETTLE_MS)
    expect(sent).toHaveLength(1)
    expect(sent[0]! - start).toBeGreaterThanOrEqual(3000 + SETTLE_MS - FRAME_MS)
  })

  it('reports at most twice a second however often the selection changes, and the last change too', () => {
    frames(2000, report.changed)
    vi.advanceTimersByTime(REPORT_GAP_MS)
    const gaps = sent.slice(1).map((at, i) => at - sent[i]!)
    expect(gaps.every((gap) => gap >= REPORT_GAP_MS)).toBe(true)
    expect(sent.length).toBeLessThanOrEqual(2000 / REPORT_GAP_MS + 1)
    expect(sent.at(-1)).toBeGreaterThanOrEqual(2000 - FRAME_MS)
  })

  it('holds a report waiting out the gap until a pan that began meanwhile has settled', () => {
    report.changed()
    report.changed()
    const panFrom = Date.now()
    frames(1000, report.moved)
    expect(sent).toHaveLength(1)
    vi.advanceTimersByTime(SETTLE_MS)
    expect(sent).toHaveLength(2)
    expect(sent[1]! - panFrom).toBeGreaterThanOrEqual(1000)
  })
})

describe('reportOf', () => {
  const view = { camera: { x: -200, y: -100, z: 2 }, viewport: { w: 1000, h: 800 }, open: { node: 'a', depth: 1, swing: FOCUS_SWING } }
  const focus = { depth: false, library: false, selection: true, edit: false, mask: false, review: false, comparing: false }
  const opened = { episode: 'episode-2', cuts: { 'episode-2': 'trailer' } }

  it('reports the part of the world in the window, in world units, the part of it nothing floats over and what is open', () => {
    const free = { x: 64, y: 56, w: 800, h: 600 }
    expect(reportOf({ online: true, focus, opened }, view, free, new Set(['a']), true)).toEqual({
      viewport: { x: 100, y: 50, width: 500, height: 400, zoom: 2 },
      free: { x: 132, y: 78, width: 400, height: 300 },
      selection: ['a'],
      open: 'a',
      film: opened,
      focused: true,
    })
  })

  it.each([
    ['offline', { online: false, focus, opened }],
    ['in the library, whose camera is not the project’s', { online: true, focus: { ...focus, library: true }, opened }],
  ])('reports nothing while %s', (_, state) => {
    expect(reportOf(state, view, null, new Set(['a']), true)).toBeNull()
  })
})

describe('onViewCommand', () => {
  const RECTS: Record<string, { x: number; y: number; w: number; h: number }> = {
    a: { x: 0, y: 0, w: 100, h: 100 },
    b: { x: 200, y: 50, w: 100, h: 100 },
  }

  function run(command: Omit<ViewCommand, 'client'> & { client?: string }, covered: ReturnType<CommandTargets['covered']> = null) {
    const goTo = vi.fn<CommandTargets['goTo']>()
    const compare = vi.fn<CommandTargets['compare']>()
    onViewCommand({ client: 'me', ...command }, 'me', { rectOf: (id) => RECTS[id] ?? null, goTo, compare, covered: () => covered })
    return { goTo: goTo.mock.calls, compare: compare.mock.calls }
  }

  it.each<[string, Parameters<typeof run>, ReturnType<typeof run>]>([
    ['another tab’s focus moves nothing', [{ client: 'other', kind: 'focus', nodes: ['a'] }], { goTo: [], compare: [] }],
    ['another tab’s compare opens nothing', [{ client: 'other', kind: 'compare', nodes: ['a', 'b'] }], { goTo: [], compare: [] }],
    [
      'focus on one node glides to it and makes it flash',
      [{ kind: 'focus', nodes: ['a', 'a'] }],
      { goTo: [[RECTS.a!, { pulse: 'a' }]], compare: [] },
    ],
    [
      'focus on several glides to their bounds without a flash',
      [{ kind: 'focus', nodes: ['a', 'b', 'gone'] }],
      { goTo: [[{ x: 0, y: 0, w: 300, h: 150 }, {}]], compare: [] },
    ],
    ['focus on ids not shown does nothing', [{ kind: 'focus', nodes: ['gone'] }], { goTo: [], compare: [] }],
    ['focus in the library does nothing', [{ kind: 'focus', nodes: ['a'] }, 'library'], { goTo: [], compare: [] }],
    ['compare passes each id once', [{ kind: 'compare', nodes: ['b', 'a', 'b'] }], { goTo: [], compare: [[['b', 'a']]] }],
    ['compare over another scene opens nothing', [{ kind: 'compare', nodes: ['a', 'b'] }, 'scene'], { goTo: [], compare: [] }],
    ['compare in the library opens nothing', [{ kind: 'compare', nodes: ['a', 'b'] }, 'library'], { goTo: [], compare: [] }],
  ])('%s', (_, args, expected) => {
    expect(run(...args)).toEqual(expected)
  })
})
