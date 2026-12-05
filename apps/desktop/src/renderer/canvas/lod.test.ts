import { describe, expect, it } from 'vitest'
import { lodOf, tierOf, type Lod, type Tier } from './lod'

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

describe('tierOf', () => {
  it.each<[number, Tier]>([
    [1200, 'full'],
    [220, 'full'],
    [219.9, 'compact'],
    [110, 'compact'],
    [109.9, 'block'],
    [36, 'block'],
    [35.9, 'dot'],
    [0, 'dot'],
  ])('draws a card %f px wide on screen, at first, at the %s tier', (width, tier) => {
    expect(tierOf(width)).toBe(tier)
  })

  it.each<[string, number, Tier, Tier]>([
    ['stays full just below its bound', 199, 'full', 'full'],
    ['drops from full once a tenth below its bound', 197, 'full', 'compact'],
    ['stays compact just above the bound over it', 241, 'compact', 'compact'],
    ['rises from compact once a tenth above that bound', 243, 'compact', 'full'],
    ['stays a block just below its bound', 33, 'block', 'block'],
    ['goes straight to the tier of its width when the zoom jumps', 20, 'full', 'dot'],
  ])('a card that was drawn at one tier %s', (_, width, previous, tier) => {
    expect(tierOf(width, previous)).toBe(tier)
  })

  it.each<[number, Tier]>([
    [300, 'full'],
    [60, 'compact'],
    [5, 'compact'],
  ])('a held card %f px wide is never drawn below compact', (width, tier) => {
    expect(tierOf(width, undefined, true)).toBe(tier)
  })
})
