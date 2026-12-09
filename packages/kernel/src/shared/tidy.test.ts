import { describe, expect, it } from 'vitest'
import type { NodeRecord, ProjectDocument } from '@picreation/core'
import { membersOf, type Box as Rect } from './frame'
import { cardFootprint, cardRect, intersects } from './layout'
import { VIEW } from './savedView'
import { tidy, tidyMoves, type Move } from './tidy'

/** A small deterministic generator (mulberry32), so each seed is the same layout on every run. */
function random(seed: number): () => number {
  let a = seed
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const item = (id: string, x: number, y: number, w = 200, h = 150) => ({ id, rect: { x, y, w, h } })
const placed = (items: { id: string; rect: Rect }[], moves: Move[]) =>
  moves.map((m) => ({ ...items.find((i) => i.id === m.id)!.rect, ...m.position }))

/** Nodes no plugin draws, which the canvas shows as 240 × 160 cards; frames as `[x, y, w, h, collapsed?]`. */
function docOf(
  cards: Record<string, [number, number]>,
  frames: Record<string, [number, number, number, number, boolean?]> = {},
): ProjectDocument {
  const nodes: Record<string, NodeRecord> = {}
  for (const [id, [x, y]] of Object.entries(cards)) nodes[id] = { id, type: 'acme.note', position: { x, y }, params: {} }
  for (const [id, [x, y, w, h, collapsed = false]] of Object.entries(frames))
    nodes[id] = { id, type: 'frame', position: { x, y }, params: { name: id, w, h, collapsed } }
  return { nodes, edges: {} }
}
const groups = (doc: ProjectDocument, frames: string[]) => frames.map((f) => membersOf(doc, f, cardRect).sort())
const applied = (doc: ProjectDocument, moves: Move[]): ProjectDocument => ({
  ...doc,
  nodes: { ...doc.nodes, ...Object.fromEntries(moves.map((m) => [m.id, { ...doc.nodes[m.id]!, position: m.position }])) },
})

describe('tidy', () => {
  it.each([1, 2, 3, 4, 5, 6, 7, 8])('leaves no two pictures overlapping, with random seed %i', (seed) => {
    const next = random(seed)
    const items = Array.from({ length: 12 }, (_, i) => item(`p${i}`, next() * 800, next() * 800, 100 + next() * 400, 100 + next() * 400))
    const edges = Array.from({ length: 6 }, () => ({ from: `p${Math.floor(next() * 12)}`, to: `p${Math.floor(next() * 12)}` }))
    const rects = placed(items, tidy(items, edges))
    expect(rects).toHaveLength(items.length)
    for (const [i, a] of rects.entries()) for (const b of rects.slice(i + 1)) expect(intersects(a, b)).toBe(false)
  })

  it('lays a chain out left to right along its lines, whatever order it lay in', () => {
    const items = [item('c', 0, 0), item('a', 600, 300), item('b', 300, 600)]
    const x = Object.fromEntries(
      tidy(items, [
        { from: 'a', to: 'b' },
        { from: 'b', to: 'c' },
      ]).map((m) => [m.id, m.position.x]),
    )
    expect(x.a).toBeLessThan(x.b!)
    expect(x.b).toBeLessThan(x.c!)
  })

  it('keeps the top-left of the box round the pictures', () => {
    const items = [item('a', 300, 120), item('b', -50, 400), item('c', 700, 900)]
    const rects = placed(items, tidy(items, []))
    expect(Math.min(...rects.map((r) => r.x))).toBe(-50)
    expect(Math.min(...rects.map((r) => r.y))).toBe(120)
  })
})

describe('tidyMoves', () => {
  it('keeps every picture of a tidied frame in it', () => {
    const doc = docOf({ a: [700, 500], b: [20, 30], c: [400, 520], d: [600, 60] }, { f: [0, 0, 1000, 800] })
    const moves = tidyMoves(doc, { frame: 'f' })
    expect(moves?.length).toBeGreaterThan(0)
    const after = applied(doc, moves!)
    expect(membersOf(after, 'f', cardRect).sort()).toEqual(['a', 'b', 'c', 'd'])
  })

  it('refuses a frame too small to hold its pictures tidied', () => {
    expect(tidyMoves(docOf({ a: [0, 0], b: [40, 40], c: [80, 80] }, { f: [0, 0, 360, 300] }), { frame: 'f' })).toBeNull()
  })

  it('moves the pictures in a frame with it when tidying the canvas', () => {
    const doc = docOf({ inside: [2100, 2100], loose: [0, 0] }, { f: [2000, 2000, 500, 400] })
    const after = applied(doc, tidyMoves(doc, 'canvas')!)
    const { x, y } = after.nodes.f!.position
    expect(after.nodes.inside!.position).toEqual({ x: x + 100, y: y + 100 })
    expect(x).not.toBe(2000)
  })

  it('keeps what is laid out beside a folded frame out of its group', () => {
    const doc = docOf({ inside: [100, 2100], loose: [0, 3000] }, { f: [0, 2000, 1000, 800, true] })
    const moves = tidyMoves(doc, 'canvas')
    expect(moves?.length).toBeGreaterThan(0)
    expect(groups(applied(doc, moves!), ['f'])).toEqual([['inside']])
  })

  it('keeps a frame inside a tidied frame whole', () => {
    const doc = docOf(
      { a: [100, 100], b: [500, 900], i1: [850, 650], i2: [1100, 700] },
      { outer: [0, 0, 1600, 1200], inner: [800, 600, 650, 400] },
    )
    const moves = tidyMoves(doc, { frame: 'outer' })
    expect(moves?.length).toBeGreaterThan(0)
    expect(groups(applied(doc, moves!), ['outer', 'inner'])).toEqual(groups(doc, ['outer', 'inner']))
  })

  it('keeps selected pictures of one frame in it, wrapping at its width', () => {
    const doc = docOf({ a: [40, 40], b: [40, 400], c: [40, 800] }, { f: [0, 0, 320, 1200] })
    const moves = tidyMoves(doc, { ids: ['a', 'b', 'c'] })
    expect(moves?.length).toBeGreaterThan(0)
    expect(groups(applied(doc, moves!), ['f'])).toEqual([['a', 'b', 'c']])
  })

  it('leaves a saved view where it is when tidying the canvas, as it is not on it', () => {
    const cards = docOf({ a: [0, 0], b: [900, 900] })
    const saved = { id: 'v', type: VIEW, position: { x: 5000, y: 5000 }, params: { name: '视图 1', w: 1000, h: 800, order: 1 } }
    const doc = { ...cards, nodes: { ...cards.nodes, v: saved } }
    expect(tidyMoves(doc, 'canvas')?.map((m) => m.id)).toEqual(['b'])
  })

  it('leaves 24 px between the cards it tidies, past their titles and their ports, wired or not', () => {
    const cards = docOf({ text: [0, 0], fox: [900, 40], lighthouse: [300, 500], loose: [60, 900] })
    const wire = (id: string, from: string, to: string) => ({ id, from: { node: from, port: 'out' }, to: { node: to, port: 'init' } })
    const doc = { ...cards, edges: { e1: wire('e1', 'text', 'fox'), e2: wire('e2', 'fox', 'lighthouse') } }
    const boxes = Object.values(applied(doc, tidyMoves(doc, 'canvas')!).nodes).map((n) => cardFootprint(cardRect(n)))
    const gaps = boxes.flatMap((a, i) =>
      boxes.slice(i + 1).map((b) => Math.max(b.x - (a.x + a.w), a.x - (b.x + b.w), b.y - (a.y + a.h), a.y - (b.y + b.h))),
    )
    expect(Math.min(...gaps)).toBe(24)
  })

  it('refuses to tidy a selection into a frame it is not in', () => {
    const doc = docOf({ a: [0, 0], b: [0, 400], c: [0, 800] }, { f: [300, 0, 400, 300] })
    expect(tidyMoves(doc, { ids: ['a', 'b', 'c'] })).toBeNull()
  })
})
