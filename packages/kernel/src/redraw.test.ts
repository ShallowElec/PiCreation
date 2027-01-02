import type { Backend, PluginContext, Progress } from '@picreation/plugin-api'
import { createProvider } from '@picreation/provider-kit'
import { describe, expect, it, vi } from 'vitest'
import { activate as activateGoogle } from '../../../plugins/provider-google/host/index.ts'
import { codec } from './codec'
import { crop, type Bitmap } from './edits'
import type { Box, Size } from './shared/steps'
import {
  engineLimits,
  erase,
  instruct,
  instructPlan,
  redraw,
  redrawPlan,
  type Engine,
  type EngineAsk,
  type EngineLimits,
  type InstructEngine,
  type Shown,
} from './redraw'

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
    await run(picture(2048, 2048), mask(2048, 2048, { x: 800, y: 800, width: 300, height: 300 }), engine)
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

  it('draws in multiples of the grid a model names', () => {
    const painted = { x: 0, y: 0, width: 1100, height: 1000 }
    expect(redrawPlan({ width: 1100, height: 1000 }, painted, engineLimits({ grid: 32 }))).toEqual([
      { box: painted, size: { width: 1120, height: 1024 } },
    ])
  })

  function banana3() {
    let backend!: Backend
    activateGoogle({
      providers: { define: createProvider },
      backends: { register: (registered) => void (backend = registered) },
    } as PluginContext)
    return backend.catalog().models.find((m) => m.id === 'gemini-nano-banana-3')!
  }

  it.each([
    [2720, 1530],
    [4096, 4096],
  ])('plans one full-size Nano Banana 3 edit at %i×%i without padding, tiling or downscaling', (width, height) => {
    const model = banana3()
    const limits = engineLimits(model.limits)
    const size = { width, height }
    const pass = { box: { x: 0, y: 0, ...size }, size }
    expect(redrawPlan(size, null, limits)).toEqual([pass])
    expect(instructPlan(size, null, limits, model.limits?.sizes)).toEqual({ pass })
  })

  it('fits a Nano Banana 3 hard mask into 2K but keeps a locally blended instruction edit at 4K', () => {
    const model = banana3()
    const limits = engineLimits(model.limits)
    const size = { width: 4096, height: 4096 }
    const box = { x: 0, y: 0, ...size }
    expect(redrawPlan(size, box, limits)).toEqual([{ box, size: { width: 2048, height: 2048 } }])
    expect(instructPlan(size, box, limits, model.limits?.sizes)).toEqual({ pass: { box, size } })
  })

  it('the engine gets the mask white a little past the painted area, fading out further the stronger the redraw', async () => {
    // The painted area and its context are the whole picture, at the native size, so the engine's mask lines up with it.
    const painted = mask(512, 512, { x: 100, y: 100, width: 312, height: 312 })
    const along = async (strength: number) => {
      const { calls, engine } = recording()
      await run(picture(512, 512), painted, engine, engineLimits({ pixels: { native: 512 * 512, max: 4.2e6 } }), { strength })
      const m = calls[0]?.mask
      // On the middle row, `d` pixels out from the painted area's left edge.
      return (d: number) => m?.data[(256 * 512 + 100 - d) * 4]
    }
    const [strong, light] = [await along(1), await along(0.2)]
    expect([strong(2), light(2)]).toEqual([255, 255])
    expect(strong(20)).toBeGreaterThan(0)
    expect(light(20)).toBe(0)
  })

  // A binary engine that clears what it can draw. Alpha shows the blend without any adjustment for tone.
  const clear: Engine = async (init, m) => ({
    bitmap: { ...init, data: init.data.map((v, i) => (i % 4 === 3 && m!.data[i - 3]! > 127 ? 0 : v)) },
  })
  const alpha = (b: Bitmap, x: number, y: number) => b.data[(y * b.width + x) * 4 + 3]!

  it.each([64, 128, 256])('a binary mask at %i px lets the engine draw to the far side of the fade, even at a corner', async (side) => {
    const painted = mask(128, 128, { x: 32, y: 32, width: 64, height: 64 })
    const limits = { native: side * side, maxPixels: side * side, maxSide: side, grid: 16 }
    const [out] = await run(painted, painted, clear, limits, { feather: 0.2 })
    // The 26 px fade extends past the midpoint where the engine would cut a soft mask off.
    expect(alpha(out!.bitmap, 12, 64)).toBeLessThan(255)
    expect(alpha(out!.bitmap, 16, 16)).toBeLessThan(255)
    expect(alpha(out!.bitmap, 0, 64)).toBe(255)
  })

  it('a narrow fade leaves no trace of the original under a single painted pixel', async () => {
    const painted = mask(64, 64, { x: 32, y: 32, width: 1, height: 1 })
    const limits = { native: 64 * 64, maxPixels: 64 * 64, maxSide: 64, grid: 16 }
    const [out] = await run(painted, painted, clear, limits, { feather: 0.04 })
    expect(alpha(out!.bitmap, 32, 32)).toBe(0)
    expect(alpha(out!.bitmap, 31, 32)).toBeGreaterThan(0)
    expect(alpha(out!.bitmap, 31, 32)).toBeLessThan(255)
  })

  it('a straight soft edge stays equally transparent across overlapping tiles', async () => {
    const painted = mask(320, 128, { x: 64, y: 24, width: 192, height: 80 })
    const limits = { native: 64 * 64, maxPixels: 64 * 64, maxSide: 64, grid: 16 }
    const [out] = await run(painted, painted, clear, limits, { feather: 0.2 })
    const row = Array.from({ length: 128 }, (_, x) => alpha(out!.bitmap, 96 + x, 12))
    expect(row[0]).toBeGreaterThan(0)
    expect(row[0]).toBeLessThan(255)
    expect(new Set(row).size).toBe(1)
  })

  it('draws the same soft edge on both sides of a tile boundary, even in a tile without any paint', async () => {
    const { calls, engine } = recording()
    const limits = { native: 64 * 64, maxPixels: 64 * 64, maxSide: 64, grid: 16 }
    const painted = mask(320, 128, { x: 64, y: 24, width: 192, height: 80 })
    await run(picture(320, 128), painted, engine, limits, { feather: 0.2, strength: 0.1 })
    // The first tile ends just before the paint. Its neighbour starts at x=32 and sees the same fade at x=54.
    const at = (tile: number, x: number) => calls[tile]!.mask!.data[(48 * 64 + x) * 4]!
    expect(at(0, 54)).toBeGreaterThan(0)
    expect(at(0, 54)).toBeLessThan(255)
    expect(at(0, 54)).toBe(at(1, 22))
    expect(at(0, 32)).toBe(0)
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

  it.each([0, 0.04, 0.2])(
    'what is drawn replaces all of the painted area and fades out past its edge, over %d of the part drawn',
    async (feather) => {
      const flat = (v: number) => ({ width: 512, height: 512, data: new Uint8Array(512 * 512 * 4).fill(v) })
      const painted = mask(512, 512, { x: 200, y: 200, width: 112, height: 112 })
      // One that draws light only where its mask lets it: past the mask's reach there is nothing new to fade into.
      const engine: Engine = async (init, m) => ({
        bitmap: { ...init, data: init.data.map((v, i) => Math.max(v, m!.data[i - (i % 4)]! ? 200 : 0)) },
      })
      const [out] = await run(flat(100), painted, engine, engineLimits(), { strength: 0.1, feather })
      const row = Array.from({ length: 512 }, (_, x) => out!.bitmap.data[(256 * 512 + x) * 4]!)
      const over = feather * (112 + 2 * 64)
      const inside = row.slice(200, 312)
      expect(Math.max(...inside) - Math.min(...inside)).toBeLessThan(3)
      expect(Math.min(...inside)).toBeGreaterThan(100)
      expect(row.slice(0, Math.floor(200 - over) - 2).every((v) => v === 100)).toBe(true)
      const edge = row.slice(Math.floor(200 - over) - 2, 201)
      const steps = edge.slice(1).map((v, i) => v - edge[i]!)
      expect(Math.min(...steps)).toBeGreaterThanOrEqual(0)
      // No jump a hard edge has: the whole way is shared out over the fade.
      const way = inside[0]! - 100
      expect(Math.max(...steps)).toBeLessThanOrEqual(feather ? (way * 3) / over : way)
      expect(steps.reduce((sum, step) => sum + step, 0)).toBe(way)
    },
  )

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

  it('says what the engine said of any tile, once', async () => {
    const said = ['没有使用 ControlNet', undefined, '没有使用 ControlNet', '尺寸有调整']
    const engine: Engine = async (init) => {
      const note = said.shift()
      return { bitmap: init, ...(note === undefined ? {} : { note }) }
    }
    const [out] = await run(picture(6000, 4000), null, engine)
    expect(out?.note).toBe('没有使用 ControlNet；尺寸有调整')
  })

  it('refuses a mask of another size than the picture, and says what to do', async () => {
    const drawn = run(picture(64, 48), mask(32, 24, { x: 0, y: 0, width: 8, height: 8 }), recording().engine)
    await expect(drawn).rejects.toThrow('蒙版是 32×24，图片是 64×48：请重新绘制蒙版')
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

  it('tells as the time left the variants still to draw after the one under way, not that one alone', async () => {
    const left: number[] = []
    const engine: Engine = async (init, _m, _ask, progress) => {
      progress({ fraction: 0.5, etaSeconds: 4 })
      return { bitmap: init }
    }
    await redraw(
      { input: picture(512, 384), mask: null, prompt: '灯塔', strength: 0.3, seed: 7, count: 3 },
      { codec, engine, limits: engineLimits(), progress: (p) => left.push(Math.round(p.etaSeconds ?? -1)) },
    )
    expect(left).toEqual([12, 8, 4])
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

describe('an instruction edit', () => {
  const edit = (input: Bitmap, m: Bitmap | null, engine: InstructEngine, sizes?: { width: number; height: number }[]) =>
    instruct(
      { input, mask: m, prompt: '把天空换成黄昏', seed: 7 },
      { codec, engine, limits: engineLimits(), ...(sizes ? { sizes } : {}), progress: (_: Progress) => undefined },
    )

  it('an instruction limited by a mask keeps every pixel outside it', async () => {
    const input = picture(512, 384)
    const m = mask(512, 384, { x: 180, y: 120, width: 90, height: 70 })
    const calls: number[] = []
    const engine: InstructEngine = async (reference) => {
      calls.push(reference.width)
      return { bitmap: { ...reference, data: reference.data.map((v) => 255 - v) } }
    }
    const [out] = await edit(input, m, engine)
    const differs = (i: number) => [0, 1, 2, 3].some((c) => out?.bitmap.data[i * 4 + c] !== input.data[i * 4 + c])
    const pixels = Array.from({ length: 512 * 384 }, (_, i) => i)
    expect(calls).toHaveLength(1)
    expect(pixels.filter((i) => !m.data[i * 4] && differs(i))).toEqual([])
    expect(differs(155 * 512 + 225)).toBe(true)
  })

  it('keeps the colour it made inside a mask when the model also changed what is round it', async () => {
    const plate = (dish: number[], cup: number[]): Bitmap => {
      const b = { width: 512, height: 512, data: new Uint8Array(512 * 512 * 4).fill(255) }
      for (let i = 0; i < 512 * 512; i++) {
        const away = Math.hypot((i % 512) - 256, Math.floor(i / 512) - 256)
        b.data.set(away < 60 ? cup : away < 120 ? dish : [120, 90, 70], i * 4)
      }
      return b
    }
    const [green, blue] = [
      [40, 190, 90],
      [30, 50, 150],
    ]
    const input = plate(green!, green!)
    const [out] = await edit(input, mask(512, 512, { x: 206, y: 206, width: 100, height: 100 }), async () => ({
      bitmap: plate(blue!, blue!),
    }))
    const at = (x: number) => [...out!.bitmap.data.subarray((256 * 512 + x) * 4, (256 * 512 + x) * 4 + 3)]
    expect([at(256), at(350)]).toEqual([blue, green])
  })

  it('an instruction keeps what the engine said of the picture', async () => {
    const [out] = await edit(picture(64, 48), null, async (reference) => ({ bitmap: reference, note: '尺寸有调整' }))
    expect(out?.note).toBe('尺寸有调整')
  })

  it('without a mask is the picture the model answers, at the input’s size whatever size it answers at', async () => {
    const engine: InstructEngine = async () => ({
      bitmap: { width: 1024, height: 1024, data: new Uint8Array(new Uint32Array(1024 * 1024).fill(0xff636363).buffer) },
    })
    const [out] = await edit(picture(640, 480), null, engine, [{ width: 1184, height: 864 }])
    expect([out?.bitmap.width, out?.bitmap.height, new Set(out?.bitmap.data)]).toEqual([640, 480, new Set([99, 255])])
  })

  it.each([
    [
      'a picture on a model with sizes, at the nearest shape',
      1000,
      750,
      null,
      [
        { width: 1024, height: 1024 },
        { width: 1184, height: 864 },
        { width: 864, height: 1184 },
      ],
      { x: 0, y: 0, width: 1000, height: 750 },
      { width: 1184, height: 864 },
      false,
    ],
    [
      'a large square, at the listed square nearest its size',
      1800,
      1800,
      null,
      [
        { width: 1024, height: 1024 },
        { width: 2048, height: 2048 },
      ],
      { x: 0, y: 0, width: 1800, height: 1800 },
      { width: 2048, height: 2048 },
      false,
    ],
    [
      'a small painted area, its region scaled toward native',
      4096,
      4096,
      { x: 1800, y: 1800, width: 300, height: 300 },
      [],
      { x: 1700, y: 1700, width: 500, height: 500 },
      { width: 1024, height: 1024 },
      false,
    ],
    [
      'a picture within the limits but off the grid, rounded up onto it',
      1030,
      1030,
      null,
      [],
      { x: 0, y: 0, width: 1030, height: 1030 },
      { width: 1040, height: 1040 },
      false,
    ],
    [
      'a listed size below the region by less than the grid, without a note',
      1030,
      1030,
      null,
      [{ width: 1024, height: 1024 }],
      { x: 0, y: 0, width: 1030, height: 1030 },
      { width: 1024, height: 1024 },
      false,
    ],
    [
      'a picture past the model’s limits, drawn smaller with a note',
      6000,
      4000,
      null,
      [],
      { x: 0, y: 0, width: 6000, height: 4000 },
      { width: 2496, height: 1664 },
      true,
    ],
  ])('is planned as one call, never tiles: %s', (_, width, height, painted, sizes, box, size, noted) => {
    const plan = instructPlan({ width, height }, painted, engineLimits(), sizes)
    expect(typeof plan === 'string' ? plan : [plan.pass, !!plan.note]).toEqual([{ box, size }, noted])
  })
})

describe('a selection shown to a model that takes no mask', () => {
  const SIDE = 512
  /** A model that draws at its best, and at most, what these pictures are: a quarter of a megapixel, so lengths are half of one's. */
  const limits = { native: SIDE ** 2, maxPixels: SIDE ** 2, maxSide: 4096, grid: 16 }
  const colour = '#ff00ff'
  const FILL: Shown = { as: 'fill', colour, words: 'Paint into the magenta: {prompt}.' }
  type Colour = [number, number, number]
  const MAGENTA: Colour = [255, 0, 255]
  const RED: Colour = [200, 30, 20]

  /** A sky that gets lighter downwards, which such a model gives back a little greyer. */
  const sky = (y: number, tall: number): Colour => [90 + Math.round((60 * y) / tall), 120, 170]
  const ground = (width = SIDE, height = SIDE): Bitmap => {
    const b = { width, height, data: new Uint8Array(width * height * 4).fill(255) }
    for (let i = 0; i < width * height; i++) b.data.set(sky(Math.floor(i / width), height), i * 4)
    return b
  }
  const at = (b: Bitmap | undefined, x: number, y: number) => [
    ...(b?.data.subarray((y * b.width + x) * 4, (y * b.width + x) * 4 + 3) ?? []),
  ]
  /** The same as a model that knows no transparency gets it. */
  const onWhite = (b: Bitmap, x: number, y: number) => {
    const alpha = b.data[(y * b.width + x) * 4 + 3]! / 255
    return at(b, x, y).map((v) => v * alpha + 255 * (1 - alpha))
  }
  const isMagenta = (b: Bitmap | undefined, x: number, y: number) => String(at(b, x, y)) === String(MAGENTA)

  /**
   * `input` changed in `m` by a model it is `shown` to, that makes the whole picture anew, a little greyer: the sky, no
   * magenta left, and `thing` in red. What it was sent, and what came of it.
   */
  async function changed(shown: Shown, m: Bitmap, thing?: (x: number, y: number) => boolean, input = ground(), native = limits.native) {
    const sent: { picture: Bitmap; prompt: string }[] = []
    const engine: InstructEngine = async (picture, _size, { prompt }) => {
      sent.push({ picture, prompt })
      const made = { ...picture, data: new Uint8Array(picture.data) }
      for (let i = 0; i < made.data.length / 4; i++) {
        const [x, y] = [i % made.width, Math.floor(i / made.width)]
        const own = thing?.(x, y) ? RED : isMagenta(picture, x, y) ? sky(y, made.height) : onWhite(picture, x, y)
        made.data.set([...own.map((v) => v - 6), 255], i * 4)
      }
      return { bitmap: made }
    }
    const spec = { input, mask: m, prompt: '一只猫', seed: 7 }
    const [made] = await instruct(spec, {
      codec,
      engine,
      limits: { ...limits, native, maxPixels: native },
      shown,
      progress: () => undefined,
    })
    return { input, picture: sent[0]?.picture, prompt: sent[0]?.prompt, made: made?.bitmap }
  }
  const box = { x: 200, y: 220, width: 100, height: 60 }

  it.each<[string, Shown, string, [boolean, boolean, boolean]]>([
    ['painted over, and a margin round it', FILL, 'Paint into the magenta: 一只猫.', [true, true, false]],
    [
      'left to be seen in an outline',
      { ...FILL, as: 'outline', words: 'Remove what is outlined.' },
      'Remove what is outlined.',
      [false, false, false],
    ],
    ['left as it is with an instruction alone', {}, '一只猫', [false, false, false]],
  ])('is %s, and the model gets the words for that', async (_, shown, words, [inside, near, far]) => {
    const { input, picture, prompt } = await changed(shown, mask(SIDE, SIDE, box))
    expect(prompt).toBe(words)
    // In the middle of it, 10 pixels beside it and 25.
    expect([250, 310, 325].map((x) => isMagenta(picture, x, 250))).toEqual([inside, near, far])
    expect(isMagenta(picture, 301, 250)).toBe(shown.as !== undefined)
    expect(at(picture, 325, 250)).toEqual(at(input, 325, 250))
  })

  const RECT = (x: number, y: number, width: number, height: number) => ({ x, y, width, height })
  it.each([
    [
      'the dents of a thing, whose shape would tell what it was',
      [RECT(200, 200, 40, 120), RECT(200, 200, 120, 40), RECT(200, 280, 120, 40)],
      290,
      true,
    ],
    [
      'nothing of what a ring goes round, as hair does a face',
      [RECT(150, 150, 200, 30), RECT(150, 320, 200, 30), RECT(150, 150, 30, 200), RECT(320, 150, 30, 200)],
      250,
      false,
    ],
    ['nothing between two things', [RECT(100, 230, 60, 60), RECT(340, 230, 60, 60)], 250, false],
  ])('paints over %s', async (_, boxes, x, over) => {
    const m = mask(SIDE, SIDE, boxes[0]!)
    for (const b of boxes) for (let y = b.y; y < b.y + b.height; y++) m.data.fill(255, (y * SIDE + b.x) * 4, (y * SIDE + b.x + b.width) * 4)
    const { picture } = await changed(FILL, m)
    expect(isMagenta(picture, x, 260)).toBe(over)
  })

  it('takes a thing back whole that reaches past where it was asked for, and nothing else', async () => {
    const { input, made } = await changed(FILL, mask(SIDE, SIDE, box), (x, y) => x > 210 && x < 380 && y > 225 && y < 275)
    expect(at(made, 370, 250)).toEqual(RED)
    for (const [x, y] of [
      [20, 250],
      [250, 20],
      [250, 480],
      [450, 250],
    ] as const)
      expect(at(made, x, y)).toEqual(at(input, x, y))
  })

  /** A figure of radius 165 whose edge is `soft` pixels wide, or with a shadow `cast` round it. */
  const cutOut = (soft: number, cast = 0): Bitmap => {
    const b = ground()
    for (let i = 0; i < SIDE ** 2; i++) {
      const out = Math.hypot((i % SIDE) - 256, Math.floor(i / SIDE) - 256) - 165
      const fades = (over: number, from: number) => Math.round(from * Math.max(0, Math.min(1, 1 - out / over)))
      if (cast && out >= 0) b.data.set([20, 20, 24, fades(cast, 190)], i * 4)
      else b.data[i * 4 + 3] = fades(soft, 255)
    }
    return b
  }
  it.each<[string, Shown, Bitmap, number]>([
    ['a cut-out with a soft edge beside its figure', FILL, cutOut(3), 71],
    ['a cut-out with a soft edge, changed by an instruction, beside its figure', {}, cutOut(3), 71],
    ['a cut-out with a soft shadow beside the place', FILL, cutOut(1, 70), 180],
    ['a cut-out with a soft shadow, changed by an instruction, beside the place', {}, cutOut(1, 70), 180],
  ])('leaves %s as it is', async (_, shown, input, x) => {
    const place = { x, y: 236, width: 40, height: 40 }
    const { made } = await changed(shown, mask(SIDE, SIDE, place), undefined, input)
    const beside: number[] = []
    for (let i = 0; i < SIDE ** 2; i++) {
      const [dx, dy] = [(i % SIDE) - x, Math.floor(i / SIDE) - place.y]
      const away = Math.max(-dx, dx - 39, -dy, dy - 39)
      if (away > 40 && [0, 1, 2, 3].some((c) => made?.data[i * 4 + c] !== input.data[i * 4 + c])) beside.push(i)
    }
    expect(beside).toEqual([])
  })

  it.each<[string, Shown | undefined]>([
    ['painted over', FILL],
    ['with an instruction alone', {}],
    ['held to', undefined],
  ])('shows a hat drawn over the head of a cut-out, its selection %s', async (_, shown) => {
    const input = ground()
    for (let i = 0; i < SIDE * 300; i++) input.data.set([0, 0, 0, 0], i * 4)
    const hat = (x: number, y: number) => x > 215 && x < 285 && y > 235 && y < 300
    const engine: InstructEngine = async (picture) => {
      const bitmap = { ...picture, data: new Uint8Array(picture.data) }
      for (let i = 0; i < SIDE ** 2; i++) {
        const [x, y] = [i % SIDE, Math.floor(i / SIDE)]
        bitmap.data.set([...(hat(x, y) ? RED : y < 300 ? [255, 255, 255] : sky(y, SIDE)), 255], i * 4)
      }
      return { bitmap }
    }
    const spec = { input, mask: mask(SIDE, SIDE, { x: 70, y: 60, width: 372, height: 380 }), prompt: '加一顶帽子', seed: 7 }
    const [made] = await instruct(spec, { codec, engine, limits, ...(shown && { shown }), progress: () => undefined })
    expect([250, 205, 20].map((x) => made?.bitmap.data[(290 * SIDE + x) * 4 + 3])).toEqual([255, 0, 0])
  })

  it.each<[string, Shown]>([
    ['painted over', FILL],
    ['with an instruction alone', {}],
  ])('takes back what was made of a line thinner than a pixel of the model’s, %s', async (_, shown) => {
    // Drawn at 128, a third of its size.
    const line = mask(375, 375, RECT(40, 188, 300, 1))
    const { made } = await changed(shown, line, (_, y) => Math.abs(y - 64) < 8, ground(375, 375), 128 ** 2)
    expect(at(made, 188, 188)).toEqual(RED)
  })

  describe('of a cut-out for an engine that reads colours alone', () => {
    const [GREEN, BLUE] = [[0, 177, 64], [30, 90, 210]] // prettier-ignore
    const hat = (x: number, y: number) => x > 190 && x < 320 && y > 120 && y < 225
    const shield = (x: number, y: number) => x > 350 && x < 420 && y > 300 && y < 400
    /** A figure with a shield, and the model that draws `made` on it: the grounds it is shown, its phases and what comes of it. Drawn at a quarter of the side its places are told for. */
    const W = SIDE / 4
    const small = { ...limits, native: W ** 2, maxPixels: W ** 2 }
    async function drawn(
      made: (x: number, y: number, second: boolean) => Colour | null | undefined,
      free = true,
      fails = false,
      phase?: string,
    ) {
      const input = ground(W, W)
      for (let i = 0; i < W ** 2; i++) {
        const [x, y] = [(i % W) * 4, Math.floor(i / W) * 4]
        input.data.set(shield(x, y) ? [150, 60, 60, 255] : x > 200 && x < 310 && y > 220 ? [180, 120, 80, 255] : [0, 0, 0, 0], i * 4)
      }
      const [grounds, phases]: [number[][], Set<string | undefined>] = [[], new Set()]
      const engine: InstructEngine = async (picture, _size, _ask, progress) => {
        grounds.push(at(picture, 5, 5))
        // Paler than it was shown, as such a model gives a ground back.
        const under = at(picture, 5, 5).map((v) => Math.round(v * 0.6 + 40))
        progress({ fraction: 0.5, ...(phase && { phase }) })
        if (fails && grounds.length > 1) throw new Error('引擎已停止')
        const bitmap = { ...picture, data: new Uint8Array(picture.data) }
        for (let i = 0; i < W ** 2; i++) {
          const [x, y] = [(i % W) * 4, Math.floor(i / W) * 4]
          const says = made(x, y, grounds.length > 1)
          const own = says ?? (says === null || !input.data[i * 4 + 3] ? under : undefined)
          if (own) bitmap.data.set([...own, 255], i * 4)
        }
        return { bitmap }
      }
      const spec = { input, mask: mask(W, W, { x: 25, y: 15, width: 88, height: 95 }), prompt: '换一件', seed: 7 }
      const progress = (p: Progress) => phases.add(p.phase)
      const [out] = await instruct(spec, { codec, engine, limits: small, shown: {}, free, plain: true, progress })
      const seen = (x: number, y: number) => {
        const i = (Math.round(y / 4) * W + Math.round(x / 4)) * 4
        return [...out!.bitmap.data.subarray(i, i + 4)]
      }
      return {
        grounds,
        phases: [...phases],
        hat: seen(250, 170),
        shield: seen(385, 350),
        parts: [365, 405].map((x) => seen(x, 350)[3]),
        top: seen(405, 308)[3],
        beside: seen(145, 360)[3],
      }
    }
    const inHat = (colour: Colour) => (x: number, y: number) => (hat(x, y) ? colour : undefined)

    it.each<[string, Colour]>([
      ['frog green', [70, 150, 50]],
      ['pale mint', [190, 235, 205]],
      ['the green of the ground itself', [40, 146, 78]],
    ])('is drawn once more on another ground when a thing seems taken for the first: %s', async (_, colour) => {
      const { grounds, phases, hat: seen } = await drawn(inHat(colour))
      expect(grounds).toEqual([GREEN, BLUE])
      expect(phases).toContain('换底色重画')
      expect(seen[3]).toBe(255)
      expect(Math.max(...colour.map((v, n) => Math.abs(v - seen[n]!)))).toBeLessThanOrEqual(8)
    })

    it('is drawn once when the thing stands out from the ground', async () => {
      const { grounds, hat: seen } = await drawn(inHat([200, 40, 40]))
      expect([grounds, seen[3]]).toEqual([[GREEN], 255])
    })

    const [OWN, left] = [[40, 146, 78] as Colour, (x: number) => x < 385]
    it.each<[string, Parameters<typeof drawn>[0], (number | undefined)[]]>([
      ['all of it is', () => null, [0, 0, 0]],
      ['one half is, and the other is of the first ground’s colour', (x, _, second) => (second && left(x) ? OWN : null), [255, 0, 0]],
      ['no part is on both', (x, _, second) => (left(x) !== second ? null : undefined), [255, 255, 255]],
      ['all but an emerald strip is', (_, y) => (y < 316 ? [15, 130, 80] : null), [0, 0, 255]],
    ])('loses something solid only where it is left out on either ground: %s', async (_, made, [a, b, top]) => {
      const { grounds, ...seen } = await drawn((x, y, second) => (shield(x, y) ? made(x, y, second) : undefined))
      expect(grounds).toEqual([GREEN, BLUE])
      expect(seen.parts).toEqual([a, b])
      expect(seen.top).toBe(top)
    })

    it('has what was left out go from the drawing that shows another thing best', async () => {
      const { hat: seen, shield: gone } = await drawn((x, y) => (shield(x, y) ? null : inHat([70, 150, 50])(x, y)))
      expect([seen[3], gone[3]]).toEqual([255, 0])
      expect(Math.abs(seen[1]! - 150)).toBeLessThanOrEqual(8)
    })

    const next = (x: number, y: number) => x > 110 && x < 180 && y > 300 && y < 420
    const shirt = (x: number, y: number) => x > 200 && x < 310 && y > 240 && y < 400
    const bag = (x: number, y: number) => x > 110 && x < 195 && y > 240 && y < 420
    it.each<[string, Colour, Colour, typeof next]>([
      ['an emerald hat and a red shirt', [15, 130, 80], [200, 40, 30], shirt],
      ['a frog green hat and an indigo bag', [70, 150, 50], [83, 69, 156], bag],
    ])('keeps a thing of the first ground’s hue whole beside another: %s', async (_, colour, other, where) => {
      const { grounds, hat: seen } = await drawn((x, y) => (where(x, y) ? other : inHat(colour)(x, y)))
      expect([grounds, seen[3]]).toEqual([[GREEN, BLUE], 255])
      expect(Math.max(...colour.map((v, n) => Math.abs(v - seen[n]!)))).toBeLessThanOrEqual(8)
    })

    it('leaves out the shadow of a thing that is drawn on either ground', async () => {
      const { grounds, beside } = await drawn((x, y, second) =>
        next(x, y) ? (second ? [25, 40, 72] : [15, 55, 29]) : inHat([200, 40, 40])(x, y),
      )
      expect([grounds.length, beside]).toEqual([2, 0])
    })

    it('is in the words of the engine while that says what it does', async () => {
      const { grounds, phases } = await drawn(inHat([70, 150, 50]), true, false, '启动引擎')
      expect([grounds.length, phases]).toEqual([2, ['启动引擎']])
    })

    it('stays solid as it was first drawn, a green thing too, when the second drawing fails', async () => {
      const both = (x: number, y: number) => (shield(x, y) ? null : inHat([70, 150, 50])(x, y))
      const { grounds, shield: kept, hat: seen } = await drawn(both, true, true)
      expect([grounds.length, kept[3], seen[3]]).toEqual([2, 255, 255])
      expect(Math.max(...[70, 150, 50].map((v, n) => Math.abs(v - seen[n]!)))).toBeLessThanOrEqual(8)
    })

    it('is drawn once, and not laid on a colour, where a drawing costs', async () => {
      const { grounds, hat: seen } = await drawn(inHat([70, 150, 50]), false)
      expect([grounds, seen]).toEqual([[[0, 0, 0]], [70, 150, 50, 255]])
    })
  })

  describe('that seems left in the picture', () => {
    const PALE: Colour = [224, 16, 224]
    type Fill = (x: number, y: number) => Colour
    const NOTE = '选区里可能残留标记色，可换一个模型'

    /**
     * `count` pictures of a model whose answers fill the mark as `fills` say, one after another, and that fails when there
     * is none left: the seeds asked for, and of each picture its seed, its colour at the right of the mark and its note.
     */
    async function tried(fills: Fill[], free: boolean, { count = 1, shown = FILL, seed = 7 as number | null, input = ground() } = {}) {
      const seeds: (number | null)[] = []
      const engine: InstructEngine = async (picture, _size, ask) => {
        const fill = fills[seeds.length]
        seeds.push(ask.seed)
        if (!fill) throw new Error('引擎已停止')
        const bitmap = { ...picture, data: new Uint8Array(picture.data) }
        for (let i = 0; i < SIDE ** 2; i++) {
          const [x, y] = [i % SIDE, Math.floor(i / SIDE)]
          if (isMagenta(picture, x, y)) bitmap.data.set(fill(x, y), i * 4)
        }
        return { bitmap }
      }
      const spec = { input, mask: mask(SIDE, SIDE, box), prompt: '一只猫', seed, count }
      const made = await instruct(spec, { codec, engine, limits, shown, free, progress: () => undefined })
      return { seeds, made: made.map(({ seed, bitmap, note }) => [seed, at(bitmap, 250, 250), note]) }
    }
    const red: Fill = () => RED
    const pale: Fill = () => PALE
    const patch: Fill = (x) => (x < 230 ? PALE : RED)

    it.each<[string, Fill[], number[], unknown[][]]>([
      [
        'is the result when it has none',
        [pale, red, red],
        [7, 9, 8],
        [
          [9, RED, undefined],
          [8, RED, undefined],
        ],
      ],
      [
        'is the result when it has as much, and says so',
        [pale, pale, red],
        [7, 9, 8],
        [
          [9, PALE, NOTE],
          [8, RED, undefined],
        ],
      ],
      [
        'gives way to the first when that has less',
        [patch, pale, red],
        [7, 9, 8],
        [
          [7, RED, NOTE],
          [8, RED, undefined],
        ],
      ],
    ])('is drawn once more where that costs nothing, with a seed no other of the set has: the second %s', async (_, fills, seeds, made) => {
      expect(await tried(fills, true, { count: 2 })).toEqual({ seeds, made })
    })

    it('keeps the first picture when the second try fails', async () => {
      expect(await tried([pale], true)).toEqual({ seeds: [7, 8], made: [[7, PALE, NOTE]] })
    })

    it('keeps the one picture that was paid for and says so', async () => {
      expect(await tried([pale], false)).toEqual({ seeds: [7], made: [[7, PALE, NOTE]] })
    })

    it('is said of the new part where a picture was made wider', async () => {
      const { made } = await tried([pale], false, { shown: { ...FILL, margins: true } })
      expect(made[0]?.[2]).toBe('新的部分里可能残留标记色，可换一个模型')
    })

    it('says that trying again may help only where no seed is fixed', async () => {
      const { made } = await tried([pale], false, { seed: null })
      expect(made[0]?.[2]).toBe('选区里可能残留标记色，可重试或换一个模型')
    })

    it('is told from a thing in magenta light', async () => {
      const lit: Fill = (x, y) => [180 + ((x * 7 + y * 3) % 76), (x * 5 + y) % 76, 180 + ((x + y * 9) % 76)]
      expect((await tried([lit], false)).made[0]?.[2]).toBeUndefined()
    })

    it.each<[string, Shown, Colour | null, string | undefined]>([
      ['something is to go', { ...FILL, erased: true }, null, NOTE],
      ['a margin is to be filled', { ...FILL, margins: true }, null, '新的部分里可能残留标记色，可换一个模型'],
      ['the picture has that colour itself', { ...FILL, erased: true }, [190, 70, 180], undefined],
      ['a thing was asked for, which may have that colour', FILL, null, undefined],
    ])('as a haze of its colour is told where %s', async (_, shown, own, note) => {
      const input = ground()
      if (own) for (let i = 0; i < SIDE ** 2 / 400; i++) input.data.set(own, i * 4)
      const haze: Fill = (x, y) => [140 + (x % 50), 60 + (y % 30), 130 + (x % 50)]
      expect((await tried([haze], false, { shown, input })).made[0]?.[2]).toBe(note)
    })
  })

  it.each<[string, Shown, number, number, Box, Box, Size]>([
    ['a small picture whole', FILL, 500, 500, RECT(10, 10, 50, 50), RECT(0, 0, 500, 500), { width: 512, height: 512 }],
    ['a window on a large one', FILL, 3000, 2000, RECT(1400, 900, 400, 200), RECT(1100, 500, 1000, 1000), { width: 512, height: 512 }],
    ['one that stays in the picture', FILL, 3000, 2000, RECT(0, 1900, 100, 100), RECT(0, 1744, 256, 256), { width: 512, height: 512 }],
    [
      'all of a large one whose margins are to be filled',
      { ...FILL, margins: true },
      2000,
      500,
      RECT(1000, 0, 1000, 500),
      RECT(0, 0, 2000, 500),
      { width: 1024, height: 256 },
    ],
  ])('sees %s', (_, shown, width, height, painted, seen, size) => {
    const plan = instructPlan({ width, height }, painted, limits, [], shown)
    expect(typeof plan === 'string' ? plan : plan.pass).toEqual({ box: seen, size })
  })

  it('leaves no edge where a thing reaches out of the window', async () => {
    const input = ground(1200, 1000)
    // The window goes from 422 to 678 and is drawn twice as large; the thing goes on to its right side.
    const { made } = await changed(FILL, mask(1200, 1000, RECT(500, 450, 100, 100)), (x, y) => x > 200 && y > 220 && y < 290, input)
    const changedBy = [660, 677, 678].map((x) => Math.abs((at(made, x, 500)[0] ?? 0) - (at(input, x, 500)[0] ?? 0)))
    expect(changedBy).toEqual([expect.closeTo(80, -1), expect.closeTo(7, -1), 0])
  })

  it('fills the margins of a picture made wider and keeps the picture within them', async () => {
    const m = mask(SIDE, SIDE, RECT(400, 0, 112, SIDE))
    // As a step fades the new into the old, which is no margin.
    for (let y = 0; y < SIDE; y++) for (let x = 380; x < 400; x++) m.data.fill(120, (y * SIDE + x) * 4, (y * SIDE + x) * 4 + 3)
    const { input, picture, made } = await changed({ ...FILL, margins: true }, m, (x) => x > 450)
    expect([398, 402].map((x) => isMagenta(picture, x, 100))).toEqual([false, true])
    expect(at(made, 470, 100)).toEqual(RED)
    expect(at(made, 300, 100)).toEqual(at(input, 300, 100))
    expect(isMagenta(made, 410, 100)).toBe(false)
  })
})

describe('an erase', () => {
  const [width, height] = [640, 480]
  const FILL = 99
  type Boxes = { x: number; y: number; width: number; height: number }[]

  /**
   * `boxes` erased from `input`, 640×480 so that one hundredth of the longer side is 6 px, by a model that answers
   * `answer`, which has no transparency.
   */
  async function erased(boxes: Boxes, answer: (picture: Bitmap, hole: Bitmap) => Bitmap | Promise<Bitmap>, input = opaque()) {
    const m = mask(width, height, boxes[0]!)
    for (const b of boxes)
      for (let y = b.y; y < b.y + b.height; y++) m.data.fill(255, (y * width + b.x) * 4, (y * width + b.x + b.width) * 4)
    const { bitmap } = await erase({ input, mask: m }, { codec, engine: async (p, h) => ({ bitmap: await answer(p, h) }) })
    /** The pixels at least `from` and at most `to` from the nearest box whose bytes are not what `byte` says. */
    const others = (from: number, to: number, byte: (i: number) => number) => {
      const found: number[] = []
      for (let i = 0; i < width * height; i++) {
        const [x, y] = [i % width, Math.floor(i / width)]
        const away = Math.min(...boxes.map((b) => Math.max(b.x - x, x - (b.x + b.width - 1), b.y - y, y - (b.y + b.height - 1), 0)))
        if (away >= from && away <= to && [0, 1, 2, 3].some((c) => bitmap.data[i * 4 + c] !== byte(i * 4 + c))) found.push(i)
      }
      return found
    }
    return { input, bitmap, others }
  }
  /** `picture` with its alpha `alpha(x)`; where that is 0 its colour is black, as in a cut-out's file. */
  const opaque = (alpha: (x: number) => number = () => 255) => {
    const p = picture(width, height)
    for (let i = 0; i < p.data.length; i += 4) {
      p.data[i + 3] = alpha((i / 4) % width)
      if (!p.data[i + 3]) p.data.fill(0, i, i + 3)
    }
    return p
  }
  /** As LaMa answers: what is marked filled in, the rest as it was, on white where it was see-through. */
  const filled = (p: Bitmap, hole: Bitmap) => ({
    ...p,
    data: p.data.map((v, i) => (i % 4 === 3 ? 255 : hole.data[i] ? FILL : p.data[i - (i % 4) + 3] ? v : 255)),
  })

  it.each<[string, Boxes]>([
    ['a thing', [{ x: 300, y: 200, width: 60, height: 40 }]],
    ['one the picture’s edge cuts off', [{ x: 0, y: 400, width: 90, height: 80 }]],
    [
      'two far apart',
      [
        { x: 40, y: 30, width: 30, height: 30 },
        { x: 560, y: 410, width: 50, height: 40 },
      ],
    ],
  ])('takes out %s with its rim, and past a soft edge leaves every pixel as it was', async (_, boxes) => {
    const { input, others } = await erased(boxes, filled)
    expect(others(0, 5, (i) => (i % 4 < 3 ? FILL : 255))).toEqual([])
    expect(others(14, Infinity, (i) => input.data[i]!)).toEqual([])
  })

  it.each([
    ['see-through', 0],
    ['half see-through', 100],
  ])('leaves the ground %s where something on it goes', async (_, alpha) => {
    const { bitmap } = await erased(
      [{ x: 300, y: 200, width: 60, height: 40 }],
      filled,
      opaque(() => alpha),
    )
    expect(new Set(bitmap.data.filter((_, i) => i % 4 === 3))).toEqual(new Set([alpha]))
  })

  it('lets the outline of a cut-out go on through what it makes up, with no veil beside it', async () => {
    // A subject up to x = 330, and a mark across its outline; the model answers the picture's shape with that outline.
    const box = { x: 300, y: 200, width: 60, height: 40 }
    const calls: string[] = []
    const { bitmap } = await erased(
      [box],
      (p, hole) => {
        const shape = p.data.every((v, i) => (i % 4 === 3 ? v === 255 : v === p.data[i - (i % 4)]))
        calls.push(shape ? 'shape' : 'picture')
        // Soft over 12 pixels, as a model draws an edge.
        const soft = (x: number) => Math.max(0, Math.min(255, Math.round(((336 - x) / 12) * 255)))
        return shape ? { ...p, data: p.data.map((v, i) => (i % 4 < 3 && hole.data[i] ? soft((i >> 2) % width) : v)) } : filled(p, hole)
      },
      opaque((x) => (x < 330 ? 255 : 0)),
    )
    const alphas = (from: number, to: number) =>
      new Set(crop(bitmap, { ...box, x: from, width: to - from }).data.filter((_, i) => i % 4 === 3))
    expect({ calls, inside: alphas(300, 326), outside: alphas(334, 360) }).toEqual({
      calls: ['picture', 'shape'],
      inside: new Set([255]),
      outside: new Set([0]),
    })
  })

  it('makes no outline of a veil, which lets the ground through by degrees', async () => {
    const answer = vi.fn(filled)
    await erased(
      [{ x: 300, y: 200, width: 60, height: 40 }],
      answer,
      opaque((x) => Math.max(0, Math.min(255, x - 200))),
    )
    expect(answer).toHaveBeenCalledOnce()
  })

  it('shows the model the subject’s own colours beyond the outline of a cut-out, not a ground to draw a rim of', async () => {
    const answer = vi.fn(filled)
    const { input } = await erased(
      [{ x: 300, y: 200, width: 60, height: 40 }],
      answer,
      opaque((x) => (x < 330 ? 255 : 0)),
    )
    const pixel = (b: Bitmap, x: number, y: number) => [...b.data.slice((y * width + x) * 4, (y * width + x + 1) * 4)]
    const shown = answer.mock.calls[0]![0]
    for (const y of [0, 220, height - 1]) expect(pixel(shown, width - 1, y)).toEqual(pixel(input, 329, y))
    expect(pixel(shown, 100, 220)).toEqual(pixel(input, 100, 220))
  })

  it('takes the tone of what it makes up from what shows alone, not from the colours hidden in the ground beside it', async () => {
    const box = { x: 340, y: 200, width: 60, height: 40 }
    const { bitmap } = await erased(
      [box],
      filled,
      opaque((x) => (x < 412 ? 255 : 0)),
    )
    expect(new Set(crop(bitmap, box).data.filter((_, i) => i % 4 < 3))).toEqual(new Set([FILL]))
  })

  it('gives whatever else waits a turn while it puts a large part of a photo back', async () => {
    const [w, h] = [2000, 1500]
    let turns = 0
    let made = false
    const count = () => {
      turns++
      if (!made) setImmediate(count)
    }
    const engine = async (p: Bitmap) => {
      setImmediate(count)
      return { bitmap: p }
    }
    await erase({ input: picture(w, h), mask: mask(w, h, { x: 100, y: 100, width: 1800, height: 1300 }) }, { codec, engine })
    made = true
    expect(turns).toBeGreaterThan(20)
  })

  it('keeps the rest exact with a model that answers all of it anew, at a size of its own', async () => {
    const { input, others } = await erased([{ x: 300, y: 200, width: 60, height: 40 }], (p) =>
      codec.resize({ ...p, data: p.data.map((v, i) => (i % 4 < 3 ? 255 - v : v)) }, 320, 240),
    )
    expect(others(14, Infinity, (i) => input.data[i]!)).toEqual([])
    expect(others(0, 0, (i) => input.data[i]!).length).toBeGreaterThan(2000)
  })
})
