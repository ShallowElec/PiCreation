import type { Bitmap } from '@picreation/plugin-api'
import { describe, expect, it } from 'vitest'
import { adjust, extend, extended, feather, recolorInPlace, seam } from './pixels.ts'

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

describe('recolouring a selection', () => {
  it('gives shadows and highlights the chosen hue and saturation and moves their mean lightness to the swatch', () => {
    const image = row([0, 120, 120], [100, 190, 120])
    recolorInPlace(image, grays(255, 255), '#CC6633')
    expect(pixels(image)).toEqual([
      [136, 68, 34],
      [221, 153, 119],
    ])
  })

  it('weighs the selection by coverage and opacity, but blends by coverage only and never changes alpha', () => {
    const image = grays(0, 40, 80, 255, 30)
    const expected = grays(104, 75, 184, 255, 30)
    for (const b of [image, expected]) {
      b.data[11] = 85
      b.data[15] = 0
    }
    recolorInPlace(image, grays(255, 85, 255, 255, 0), '#808080')
    expect(image).toEqual(expected)
  })

  it.each([0, 255])('can turn a flat selection of gray %i into the exact chosen colour', (v) => {
    const image = grays(v)
    recolorInPlace(image, grays(255), '#2aB490')
    expect(pixels(image)).toEqual([[42, 180, 144]])
  })

  it('keeps a black-and-white pattern visible and coloured even when the target is dark', () => {
    const image = grays(0, 255)
    recolorInPlace(image, grays(255, 255), '#000080')
    const [shadow, highlight] = pixels(image).map((p) => p[2]!)
    expect(shadow).toBeGreaterThan(0)
    expect(highlight).toBeGreaterThan(shadow!)
    expect(shadow! + highlight!).toBe(256)
  })

  it.each([
    ['#000010', 8],
    ['#000018', 12],
    ['#efffff', 247],
  ])('keeps the mean lightness of %s even near black or white', (color, expected) => {
    const image = grays(0, 255)
    recolorInPlace(image, grays(255, 255), color)
    const [dark, light] = pixels(image).map((p) => (Math.min(...p) + Math.max(...p)) / 2)
    expect(light).toBeGreaterThan(dark!)
    expect((dark! + light!) / 2).toBe(expected)
  })

  it.each(['#000000', '#ffffff'])('retains detail even when the chosen colour is %s', (color) => {
    const image = grays(50, 150)
    recolorInPlace(image, grays(255, 255), color)
    const [dark, light] = firsts(image)
    expect(light).toBeGreaterThan(dark!)
    const furthestFromTarget = color === '#000000' ? light : 255 - dark!
    expect(furthestFromTarget).toBeLessThan(50)
  })

  it('leaves every channel alone when the mask is empty', () => {
    const image = row([17, 33, 71])
    recolorInPlace(image, grays(0), '#ff0000')
    expect(pixels(image)).toEqual([[17, 33, 71]])
  })
})

describe('extending a picture', () => {
  it('makes the picture exactly as large as the pads dragged, off the grid of 16 too', () => {
    expect(extended({ left: 0, right: 178, top: 0, bottom: 0 }, { width: 1024, height: 1024 })).toEqual({ width: 1202, height: 1024 })
  })

  it('places the picture at its left and top pads and stretches its edge pixels into the new area', () => {
    const out = extend(grays(10, 20), { left: 1, top: 0, right: 0, bottom: 1 }, { width: 3, height: 2 })
    expect(firsts(out)).toEqual([10, 10, 20, 10, 10, 20])
  })

  it('masks the new area white and fades from the extended edges into the picture over the feather', () => {
    const mask = seam({ width: 6, height: 1 }, { left: 2, top: 0, right: 0, bottom: 0 }, { width: 8, height: 1 }, 4)
    expect(firsts(mask)).toEqual([255, 255, 255, 191, 128, 64, 0, 0])
  })

  it.each([
    [{ width: 512, height: 512 }, 32],
    [{ width: 2048, height: 1536 }, 92],
  ])('fades an extension over a share of the shorter side of %j, at least 32 px', (size, px) => {
    expect(feather(size)).toBe(px)
  })
})
