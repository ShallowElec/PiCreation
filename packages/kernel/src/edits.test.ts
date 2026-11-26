import { describe, expect, it } from 'vitest'
import { codec } from './codec'
import { adjust, blend, cut, extend, feather, padded, runEdit, seam, type Bitmap } from './edits'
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

const none = { crop: null, rotate: 0, flip: false, brightness: 0, contrast: 0, saturation: 0 } as const

describe('adjust', () => {
  it.each([
    ['brightness 0.5 adds a quarter of the range', { brightness: 0.5 }, [100, 100, 100], [164, 164, 164]],
    ['contrast 1 doubles the distance from mid-gray', { contrast: 1 }, [100, 200, 128], [72, 255, 128]],
    ['contrast -1 makes every pixel mid-gray', { contrast: -1 }, [10, 200, 90], [128, 128, 128]],
    ['saturation -1 turns a colour to its luma, red weighted as red', { saturation: -1 }, [200, 100, 50], [124, 124, 124]],
  ])('%s', (_, change, from, to) => {
    expect(pixels(adjust(row(from), { ...none, ...change }))).toEqual([to])
  })

  it.each([
    ['turns 90° clockwise, so the left pixel ends on top', { rotate: 90 as const }, { width: 1, height: 2 }, [1, 2]],
    ['turns 270° clockwise, so the right pixel ends on top', { rotate: 270 as const }, { width: 1, height: 2 }, [2, 1]],
    ['mirrors left to right', { flip: true }, { width: 2, height: 1 }, [2, 1]],
    ['keeps the shares of the picture the crop gives', { crop: { x: 0.5, y: 0, w: 0.5, h: 1 } }, { width: 1, height: 1 }, [2]],
  ])('%s', (_, change, size, expected) => {
    const out = adjust(grays(1, 2), { ...none, ...change })
    expect({ width: out.width, height: out.height, pixels: firsts(out) }).toEqual({ ...size, pixels: expected })
  })
})

describe('extending a picture', () => {
  it('places the picture at its left and top pads and stretches its edge pixels into the new area', () => {
    const out = extend(grays(10, 20), { left: 1, top: 0, right: 0, bottom: 1 }, { width: 3, height: 2 })
    expect(firsts(out)).toEqual([10, 10, 20, 10, 10, 20])
  })

  it('masks the new area white and fades from the extended edges into the picture over the feather', () => {
    const mask = seam({ width: 6, height: 1 }, { left: 2, top: 0, right: 0, bottom: 0 }, { width: 8, height: 1 }, 4)
    expect(firsts(mask)).toEqual([255, 255, 255, 191, 128, 64, 0, 0])
  })
})

describe('the engine grid', () => {
  it('pads a picture out to the grid and cuts it back to exactly the pixels it had', () => {
    const picture = grays(10, 20, 30)
    const grid = padded(picture, { width: 16, height: 1 })
    expect(grid.width).toBe(16)
    expect(cut(grid, picture)).toEqual(picture)
  })

  it.each([
    [{ width: 512, height: 512 }, 32],
    [{ width: 2048, height: 1536 }, 92],
  ])('fades an extension over a share of the shorter side of %j, at least 32 px', (size, px) => {
    expect(feather(size)).toBe(px)
  })
})

describe('blend', () => {
  it('keeps the old picture under black, takes the new one under white, and mixes between', () => {
    expect(firsts(blend(grays(0, 0, 0), grays(200, 200, 200), grays(0, 255, 128)))).toEqual([0, 200, 100])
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

  it.each([
    ['an inpaint', { kind: 'inpaint' as const, mask: 'm.png', prompt: '', strength: 1, seed: null }],
    ['an outpaint', { kind: 'outpaint' as const, pad: { left: 0, top: 0, right: 16, bottom: 0 }, prompt: '', seed: null }],
  ])('%s whose redraw comes back lighter meets the picture without a step', async (_, step) => {
    const tools = { codec, engine: lighter, limits: engineLimits(), progress: () => undefined }
    const { bitmap } = await runEdit(step, ramp, { codec, asset: async () => half, redraw: (spec) => redraw(spec, tools), prompt: '灯塔' })
    const at = (x: number) => bitmap.data[(16 * bitmap.width + x) * 4] ?? 0
    // Kept pixels stay exact, and the redrawn ones carry on from them as the engine drew them, not 20 levels above.
    expect(at(10)).toBe(70)
    expect(Math.abs(at(50) - 110)).toBeLessThanOrEqual(1)
  })
})
