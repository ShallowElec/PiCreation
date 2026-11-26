import type { Progress } from '@picreation/plugin-api'
import { describe, expect, it } from 'vitest'
import { codec } from './codec'
import type { Bitmap } from './edits'
import { engineLimits, redraw, redrawPlan, type Engine, type EngineAsk, type EngineLimits } from './redraw'

/** A picture whose every byte differs from its neighbours, so a pixel out of place shows. */
function picture(width: number, height: number): Bitmap {
  const pixels = new Uint32Array(width * height)
  for (let i = 0; i < pixels.length; i++) pixels[i] = Math.imul(i, 2654435761)
  return { width, height, data: new Uint8Array(pixels.buffer) }
}

/** A black mask of `width`×`height`, white inside `box`. */
function mask(width: number, height: number, box: { x: number; y: number; width: number; height: number }): Bitmap {
  // Whole pixels at a time, opaque black then opaque white, as little-endian words.
  const pixels = new Uint32Array(width * height).fill(0xff000000)
  for (let y = box.y; y < box.y + box.height; y++) pixels.fill(0xffffffff, y * width + box.x, y * width + box.x + box.width)
  return { width, height, data: new Uint8Array(pixels.buffer) }
}

/** An engine that keeps each call's init and ask, and draws what `draw` makes of the init, at ¥0.1 a call. */
function recording(draw: (init: Bitmap) => Bitmap = (init) => init, seed?: number) {
  const calls: { init: Bitmap; mask: Bitmap | null; ask: EngineAsk }[] = []
  const engine: Engine = async (init, m, ask) => {
    calls.push({ init, mask: m, ask })
    return { bitmap: draw(init), cost: { amount: 0.1, currency: 'CNY' }, ...(seed === undefined ? {} : { seed: ask.seed ?? seed }) }
  }
  return { calls, engine }
}

const run = (input: Bitmap, m: Bitmap | null, engine: Engine, limits: EngineLimits = engineLimits(), more = {}) =>
  redraw(
    { input, mask: m, prompt: '灯塔', strength: 0.3, seed: 7, ...more },
    { codec, engine, limits, progress: (_: Progress) => undefined },
  )

const same = (a: Uint8Array, b: Uint8Array) =>
  Buffer.from(a.buffer, a.byteOffset, a.length).equals(Buffer.from(b.buffer, b.byteOffset, b.length))

describe('redraw', () => {
  it('tiling with an engine that changes nothing returns the picture unchanged', async () => {
    const input = picture(6000, 4000)
    const { calls, engine } = recording()
    const [out] = await run(input, null, engine)
    expect(calls.length).toBeGreaterThan(1)
    expect(same(out?.bitmap.data ?? new Uint8Array(), input.data)).toBe(true)
  })

  it('a masked redraw draws only the region around the mask, at about native size', async () => {
    const { calls, engine } = recording()
    await run(picture(4096, 4096), mask(4096, 4096, { x: 1800, y: 1800, width: 300, height: 300 }), engine)
    // 300 px and a third of it on each side make 500 px, scaled to the model's native megapixel.
    expect(calls.map((c) => [c.init.width, c.init.height, !!c.mask])).toEqual([[1024, 1024, true]])
  })

  it.each([
    ['an outpaint of 1600×1200 by 200 on every side', 2000, 1600, { x: 0, y: 0, width: 2000, height: 1600 }, { width: 2000, height: 1600 }],
    ['a large inpaint', 2048, 2048, { x: 300, y: 300, width: 1448, height: 1448 }, { width: 2048, height: 2048 }],
    ['a region off the grid', 1100, 1000, { x: 0, y: 0, width: 1100, height: 1000 }, { width: 1104, height: 1008 }],
  ])('a masked region larger than native is drawn pixel for pixel within the limits: %s', (_, width, height, painted, size) => {
    expect(redrawPlan({ width, height }, painted, engineLimits())).toEqual([{ box: { x: 0, y: 0, width, height }, size }])
  })

  it('the engine gets the mask white a little past the painted area, fading out further the stronger the redraw', async () => {
    // The painted area and its context are the whole picture, at the native size, so the engine's mask lines up with it.
    const painted = mask(1024, 1024, { x: 200, y: 200, width: 624, height: 624 })
    const along = async (strength: number) => {
      const { calls, engine } = recording()
      await run(picture(1024, 1024), painted, engine, engineLimits(), { strength })
      const m = calls[0]?.mask
      // On the middle row, `d` pixels out from the painted area's left edge.
      return (d: number) => m?.data[(512 * 1024 + 200 - d) * 4]
    }
    const [strong, light] = [await along(1), await along(0.2)]
    expect([strong(5), light(5)]).toEqual([255, 255])
    expect(strong(40)).toBeGreaterThan(0)
    expect(light(40)).toBe(0)
  })

  it('tiles fade into the tiles drawn before them across their overlap, with no seam', async () => {
    // Each call paints its whole tile one gray, lighter for each tile.
    let call = 0
    const engine: Engine = async (init) => ({ bitmap: { ...init, data: new Uint8Array(init.data.length).fill(60 * ++call) } })
    // Three tiles of 64 at 0, 32 and 64.
    const small = { native: 64 * 64, maxPixels: 64 * 64, maxSide: 64, grid: 16 }
    const [out] = await run(picture(128, 64), null, engine, small)
    const row = Array.from({ length: 128 }, (_, x) => out?.bitmap.data[(32 * 128 + x) * 4] ?? 0)
    const steps = row.slice(1).map((v, x) => v - (row[x] ?? 0))
    expect([row[0], row[127]]).toEqual([60, 180])
    expect(Math.min(...steps)).toBeGreaterThanOrEqual(0)
    expect(Math.max(...steps)).toBeLessThan(10)
  })

  it('pixels outside the mask are kept exactly', async () => {
    const input = picture(512, 384)
    const m = mask(512, 384, { x: 180, y: 120, width: 90, height: 70 })
    const { engine } = recording((init) => ({ ...init, data: init.data.map((v) => 255 - v) }))
    const [out] = await run(input, m, engine, engineLimits(), { strength: 1 })
    const differs = (i: number) => [0, 1, 2, 3].some((c) => out?.bitmap.data[i * 4 + c] !== input.data[i * 4 + c])
    const pixels = Array.from({ length: 512 * 384 }, (_, i) => i)
    expect(pixels.filter((i) => !m.data[i * 4] && differs(i))).toEqual([])
    expect(differs(155 * 512 + 225)).toBe(true)
  })

  it.each([
    [2048, 2048, 1],
    [4096, 2048, 15],
    [6000, 4000, 35],
  ])('an upscale past the limit is planned as tiles and costed per tile: %i×%i in %i', async (width, height, tiles) => {
    expect(redrawPlan({ width, height }, null, engineLimits())).toHaveLength(tiles)
    const { calls, engine } = recording()
    const [out] = await run(picture(width, height), null, engine)
    expect(calls).toHaveLength(tiles)
    expect(out?.cost?.amount).toBeCloseTo(0.1 * tiles)
  })

  it('draws each variant with the next seed', async () => {
    const { calls, engine } = recording(undefined, 0)
    const variants = await run(picture(64, 64), null, engine, engineLimits(), { count: 3 })
    expect(calls.map((c) => c.ask.seed)).toEqual([7, 8, 9])
    expect(variants.map((v) => v.seed)).toEqual([7, 8, 9])
  })

  it('draws every tile of a variant with the seed the engine picked for the first', async () => {
    const { calls, engine } = recording(undefined, 42)
    const small = { native: 64 * 64, maxPixels: 64 * 64, maxSide: 64, grid: 16 }
    await run(picture(128, 64), null, engine, small, { seed: null })
    expect(calls.map((c) => c.ask.seed)).toEqual([null, 42, 42])
  })

  it('takes the limits a model declares, and defaults that draw 4.2 MP in one call', () => {
    expect(engineLimits({ pixels: { native: 512 * 512, max: 1e6 }, side: 1536 })).toEqual({
      native: 512 * 512,
      maxPixels: 1e6,
      maxSide: 1536,
      grid: 16,
    })
    expect(redrawPlan({ width: 2048, height: 2048 }, null, engineLimits())).toEqual([
      { box: { x: 0, y: 0, width: 2048, height: 2048 }, size: { width: 2048, height: 2048 } },
    ])
  })
})
