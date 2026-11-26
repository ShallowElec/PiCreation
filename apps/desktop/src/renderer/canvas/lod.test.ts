import { describe, expect, it } from 'vitest'
import { lodOf, type Lod } from './lod'

describe('lodOf', () => {
  it.each<[number, boolean, Lod]>([
    [1200, false, 'full'],
    [160, false, 'full'],
    [159.9, false, 'thumb'],
    [48, false, 'thumb'],
    [47.9, false, 'block'],
    [12, false, 'block'],
    [11.9, false, 'dot'],
    [0, false, 'dot'],
    [160, true, 'full'],
    [100, true, 'thumb'],
    [30, true, 'thumb'],
    [2, true, 'thumb'],
  ])('draws a picture %f px wide on screen (held: %s) as %s', (width, held, lod) => {
    expect(lodOf(width, held)).toBe(lod)
  })
})
