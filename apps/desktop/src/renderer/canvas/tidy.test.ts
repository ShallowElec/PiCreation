import { describe, expect, it } from 'vitest'
import type { NodeRecord, ProjectDocument } from '@picreation/core'
import { membersOf } from '@picreation/kernel/shared/frame'
import type { Rect } from './camera'
import { cardRect, intersects } from './geometry'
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

/** Nodes no plugin draws, which the canvas shows as cards of one size; frames as `[x, y, w, h]`. */
function docOf(cards: Record<string, [number, number]>, frames: Record<string, [number, number, number, number]> = {}): ProjectDocument {
  const nodes: Record<string, NodeRecord> = {}
  for (const [id, [x, y]] of Object.entries(cards)) nodes[id] = { id, type: 'acme.note', position: { x, y }, params: {} }
  for (const [id, [x, y, w, h]] of Object.entries(frames))
    nodes[id] = { id, type: 'frame', position: { x, y }, params: { name: id, w, h, collapsed: false } }
  return { nodes, edges: {} }
}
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
})
