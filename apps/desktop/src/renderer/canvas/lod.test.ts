import { describe, expect, it } from 'vitest'
import { CardTiers, frameNameScale, lodOf, tierOf, type Lod, type Tier } from './lod'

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
  it.each<[number, Tier, Tier]>([
    [1200, 'full', 'full'],
    [110, 'full', 'full'],
    [110, 'compact', 'compact'],
    [109.9, 'full', 'block'],
    [36, 'full', 'block'],
    [35.9, 'full', 'dot'],
    [0, 'full', 'dot'],
  ])('draws a card %f px wide on screen, while the zoom draws text %s, at first, at the %s tier', (width, text, tier) => {
    expect(tierOf(width, text).tier).toBe(tier)
  })

  it.each<[string, number, Tier, Tier]>([
    ['stays compact just below the bound under it', 100, 'compact', 'compact'],
    ['drops from compact once a tenth below that bound', 98, 'compact', 'block'],
    ['drops from full once a tenth below the same bound', 98, 'full', 'block'],
    ['stays a block just above its bound', 120, 'block', 'block'],
    ['goes straight to the tier of its width when the zoom jumps', 20, 'full', 'dot'],
  ])('a card that was drawn at one tier %s', (_, width, previous, tier) => {
    expect(tierOf(width, 'compact', previous).tier).toBe(tier)
  })

  it.each<[number, Tier]>([
    [300, 'compact'],
    [60, 'compact'],
    [5, 'compact'],
  ])('a held card %f px wide is never drawn below compact', (width, tier) => {
    expect(tierOf(width, 'compact', undefined, true).tier).toBe(tier)
  })

  it.each<[number, boolean]>([
    [86, false],
    [120, true],
  ])('a held card %f px wide draws its name only as a card of its width that is not held would: %s', (width, titled) => {
    expect(tierOf(width, 'compact', undefined, true).titled).toBe(titled)
  })
})

describe('frameNameScale', () => {
  // A name is 22 px tall before it is scaled; above a frame are the 40 px gap between cards and the 28 px chrome.
  it('keeps a frame name at 11% inside the 68 world px above its frame', () => {
    expect(frameNameScale(0.11) * 22).toBeLessThanOrEqual(68)
  })

  it('draws a frame name at its own size at 100%', () => {
    expect(frameNameScale(1)).toBe(1)
  })
})

describe('CardTiers', () => {
  it.each([1, 0.8, 0.5])('draws a narrow card at zoom %f at the tier of a wide one beside it', (zoom) => {
    const tiers = new CardTiers()
    expect(tiers.draw('narrow', 240, zoom, false).tier).toBe(tiers.draw('wide', 640, zoom, false).tier)
  })

  it('draws two cards of one width alike at one zoom, though one of them was drawn before at another', () => {
    const tiers = new CardTiers()
    tiers.draw('earlier', 320, 0.36, false)
    expect(tiers.draw('earlier', 320, 0.32, false)).toEqual(tiers.draw('later', 320, 0.32, false))
  })

  it.each<[string, number[], Tier]>([
    ['in full from about 70%', [0.7], 'full'],
    ['compact below that', [0.68], 'compact'],
    ['still in full just under that, zoomed out from 100%', [1, 0.63], 'full'],
    ['compact once a tenth under it', [1, 0.61], 'compact'],
    ['still compact just over it, zoomed in from 50%', [0.5, 0.75], 'compact'],
  ])('draws text %s', (_, zooms, tier) => {
    const tiers = new CardTiers()
    expect(zooms.map((z) => tiers.draw('card', 640, z, false).tier).at(-1)).toBe(tier)
  })
})
