import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SETTLE_MS } from './navigation'
import { clientView, REPORT_GAP_MS, reporter, type Reporter } from './viewReport'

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

it('reports the part of the world in the window, in world units', () => {
  expect(clientView({ x: -200, y: -100, z: 2 }, { w: 1000, h: 800 }, new Set(['a']), 'a', true)).toEqual({
    viewport: { x: 100, y: 50, width: 500, height: 400, zoom: 2 },
    selection: ['a'],
    open: 'a',
    focused: true,
  })
})
