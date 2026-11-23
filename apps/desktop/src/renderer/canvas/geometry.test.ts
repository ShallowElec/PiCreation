import { describe, expect, it } from 'vitest'
import { besides, zoneAt } from './geometry'

describe('besides', () => {
  const source = { x: 0, y: 0, w: 200, h: 150 }
  const size = { w: 200, h: 150 }

  it('puts a variant to the right of its source when there is room', () => {
    expect(besides(source, size, [source])).toEqual({ x: 240, y: 0 })
  })

  it('goes below when the right is taken', () => {
    expect(besides(source, size, [source, { x: 240, y: 0, w: 200, h: 150 }])).toEqual({ x: 0, y: 230 })
  })

  it('keeps going right when every place around is taken', () => {
    const taken = [source, { x: 240, y: 0, w: 200, h: 150 }, { x: -500, y: -500, w: 960, h: 520 }, { x: -500, y: 200, w: 940, h: 400 }]
    expect(besides(source, size, taken)).toEqual({ x: 480, y: 0 })
  })
})

describe('zoneAt', () => {
  const target = { x: 0, y: 100, w: 300, h: 300 }

  it.each([
    [90, 'reference'],
    [150, 'reference'],
    [250, 'init'],
    [350, 'control'],
    [500, 'control'],
  ] as const)('gives a drop at y %d the role %s', (y, role) => {
    expect(zoneAt(target, y)).toBe(role)
  })
})
