import { describe, expect, it } from 'vitest'
import { codec } from './codec'
import { blend, cut, padded, type Bitmap } from './edits'
import { engineLimits, redraw } from './redraw'

/** One row of pixels, each given as [R, G, B]. */
const row = (...pixels: number[][]): Bitmap => ({
  width: pixels.length,
  height: 1,
  data: Uint8Array.from(pixels.flatMap((p) => [...p, 255])),
})
/** One row of gray pixels. */
const grays = (...values: number[]) => row(...values.map((v) => [v, v, v]))
const pixels = (b: Bitmap) => Array.from({ length: b.width * b.height }, (_, i) => [...b.data.subarray(i * 4, i * 4 + 3)])
const firsts = (b: Bitmap) => pixels(b).map((p) => p[0])

describe('the engine grid', () => {
  it('pads a picture out to the grid and cuts it back to exactly the pixels it had', () => {
    const picture = grays(10, 20, 30)
    const grid = padded(picture, { width: 16, height: 1 })
    expect(grid.width).toBe(16)
    expect(cut(grid, picture)).toEqual(picture)
  })
})

describe('blend', () => {
  it('keeps the old picture under black, takes the new one under white, and mixes between', async () => {
    expect(firsts(await blend(grays(0, 0, 0), grays(200, 200, 200), grays(0, 255, 128)))).toEqual([0, 200, 100])
  })

  it('fades in over see-through ground in its own colour, not in the black hidden there', async () => {
    const ground = { width: 1, height: 1, data: new Uint8Array(4) }
    expect([...(await blend(ground, grays(200), grays(128))).data]).toEqual([200, 200, 200, 128])
  })
})

describe('redrawing part of a picture', () => {
  /** A 64×32 picture whose gray rises from left to right. */
  const ramp: Bitmap = {
    width: 64,
    height: 32,
    data: new Uint8Array(64 * 32 * 4).map((_, i) => (i % 4 === 3 ? 255 : 60 + ((i >> 2) % 64))),
  }
  /** The right half white. */
  const half: Bitmap = { width: 64, height: 32, data: new Uint8Array(64 * 32 * 4).map((_, i) => ((i >> 2) % 64 >= 32 ? 255 : 0)) }
  /** An engine that draws the picture it is given again, 20 levels lighter, as a VAE round trip can. */
  const lighter = async (init: Bitmap) => ({ bitmap: { ...init, data: init.data.map((v, i) => (i % 4 === 3 ? v : v + 20)) }, seed: 1 })

  it('a redraw that comes back lighter meets the picture without a step', async () => {
    const tools = { codec, engine: lighter, limits: engineLimits(), progress: () => undefined }
    const [drawn] = await redraw({ input: ramp, mask: half, prompt: '灯塔', strength: 1, seed: null }, tools)
    const at = (x: number) => drawn?.bitmap.data[(16 * ramp.width + x) * 4] ?? 0
    // Kept pixels stay exact, and the redrawn ones carry on from them as the engine drew them, not 20 levels above.
    expect(at(10)).toBe(70)
    expect(Math.abs(at(50) - 110)).toBeLessThanOrEqual(1)
  })
})
