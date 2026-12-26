import { test } from 'vitest'
import type { Rect } from './camera'
import { createIndex } from './spatial'
import { Wires, type Line } from './wires'

test('moving across empty canvas with 200 wires', async ({ bench }) => {
  const cards = new Map<string, Rect>()
  const lines = Array.from({ length: 200 }, (_, i): Line => {
    const from = `a${i}`
    const to = `b${i}`
    const x = i % 20 === 0 ? 600 : 0
    const a = { x, y: i * 400, w: 320, h: 240 }
    const b = { ...a, x: 600 - x }
    cards.set(from, a)
    cards.set(to, b)
    return { id: `e${i}`, from, to, a, b, ends: [from, to], role: 'reference', real: true }
  })
  const index = createIndex(Array.from(cards, ([id, rect]) => ({ id, rect })))
  const rectOf = (id: string) => cards.get(id) ?? null
  const wires = new Wires()
  wires.set({
    lines,
    rectOf,
    boxOf: rectOf,
    cardsIn: (area) => index.query(area).map((id) => cards.get(id)!),
    framesIn: () => [],
    chrome: [],
    grids: new Map(),
    selected: new Set(),
    wire: null,
    drawing: () => null,
    tierOf: () => 'full',
    flowing: new Set(),
    springs: false,
  })
  const points = Array.from({ length: 100 }, (_, i) => ({ x: 400 + i, y: 10 }))
  await bench('100 misses', () => {
    for (const p of points) if (wires.at(p) !== null) throw new Error('Pointer crossed a wire')
  }).run({ time: 200, iterations: 5, warmupTime: 100, warmupIterations: 2 })
})
