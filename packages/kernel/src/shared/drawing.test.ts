import { expect, it } from 'vitest'
import { drawingSchema, MAX_POINTS, MAX_STROKES } from './drawing'
import { resultSchema } from './image'

const p = { x: 0, y: 1 }
const stroke = { points: [p], diameter: 1, erase: false }
const base = `${'a'.repeat(64)}.png`
const pose = Array.from({ length: 18 }, (_, i) => ({ x: i / 18, y: 0.3 }))

it('keeps a processed line base, dots and eraser marks on the result that owns them', () => {
  const drawing = { kind: 'lineart', base, strokes: [stroke, { ...stroke, erase: true, diameter: 0.2 }] }
  const saved = resultSchema.parse({ asset: `${'b'.repeat(64)}.png`, width: 800, height: 600, drawing })
  expect(saved.drawing).toEqual(drawing)
  expect(drawingSchema.parse({ kind: 'lineart', base, strokes: [] })).toMatchObject({ base })
})

it.each([
  ['a partial skeleton', { kind: 'pose', people: [pose.slice(1)] }],
  ['a third person', { kind: 'pose', people: [pose, pose, pose] }],
  ['an off-paper joint', { kind: 'pose', people: [pose.with(7, { x: -0.01, y: 0 })] }],
  ['an invisible brush', { kind: 'scribble', strokes: [{ ...stroke, diameter: 0 }] }],
  ['an oversized brush', { kind: 'lineart', strokes: [{ ...stroke, diameter: 1.01 }] }],
  ['an empty stroke', { kind: 'lineart', strokes: [{ ...stroke, points: [] }] }],
  ['an out-of-frame stroke', { kind: 'scribble', strokes: [{ ...stroke, points: [{ x: 0.1, y: 1.1 }] }] }],
  ['erasures with no paper or ink', { kind: 'lineart', strokes: [{ ...stroke, erase: true }] }],
  ['a local path', { kind: 'lineart', strokes: [stroke], base: '/home/user/photo.png' }],
  ['an unprocessed JPEG', { kind: 'lineart', strokes: [], base: `${'a'.repeat(64)}.jpg` }],
  ['a tracing overlay', { kind: 'lineart', strokes: [stroke], trace: base }],
] as const)('rejects a drawing with %s', (_, drawing) => {
  expect(drawingSchema.safeParse(drawing).success).toBe(false)
})

it('bounds work across the entire imported sketch, not just each stroke', () => {
  const half = { ...stroke, points: Array(MAX_POINTS / 2).fill(p) }
  expect(drawingSchema.safeParse({ kind: 'scribble', strokes: [half, half, stroke] }).success).toBe(false)
  expect(drawingSchema.safeParse({ kind: 'scribble', strokes: Array(MAX_STROKES + 1).fill(stroke) }).success).toBe(false)
})
