import { describe, expect, it } from 'vitest'
import { besides } from './geometry'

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
