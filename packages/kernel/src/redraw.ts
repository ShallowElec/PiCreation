/**
 * The app's redraw: an engine draws a picture again, all of it or only where a mask lets through, and the result goes
 * back into the picture so that whatever the mask keeps stays exactly as it was. Every step that redraws uses it, so
 * each gets the same handling of the engine's limits:
 *
 * - A masked redraw draws only the mask's surroundings: a region smaller than the size the model draws best at is drawn
 *   larger, to gain detail, and a larger one at its own size while the model can draw it in one call, so a large picture
 *   never goes to the engine whole and a large region loses no detail.
 * - A picture past the most the model draws in one call goes in overlapping tiles, each starting from the tiles already
 *   put back and faded into them, so no seam shows.
 *
 * The plan of engine calls is computed apart from running them, so an estimate counts exactly the calls a run makes.
 */
import type { Cost, Limits, Progress } from '@picreation/plugin-api'
import { blend, blurred, crop, cut, grown, matchTone, padded, paste, type Bitmap, type Codec } from './edits'
import { sumCosts } from './shared/image'
import { sizeBlocker, type Box, type Size } from './shared/steps'

/** What a model draws well and at most in one call. */
export interface EngineLimits {
  /** The pixels it draws best at. */
  native: number
  maxPixels: number
  maxSide: number
  /** Its sizes are multiples of this. */
  grid: number
}

/**
 * The limits a model declares in its catalog, and for what it leaves out what SDXL and Flux models do: about a
 * megapixel natively, at most 4.2 MP and 4096 on a side, on a grid of 16.
 */
export function engineLimits(limits?: Limits): EngineLimits {
  return { native: limits?.pixels?.native ?? 1024 * 1024, maxPixels: limits?.pixels?.max ?? 4.2e6, maxSide: limits?.side ?? 4096, grid: 16 }
}

/**
 * One engine call: the part of the picture it redraws, and the size it draws that part at. A size that is the part
 * padded out to the grid draws it pixel for pixel; any other is the part scaled.
 */
export interface Pass {
  box: Box
  size: Size
}

/**
 * How far a region is scaled at most. A region smaller than the model's native size is drawn larger, toward it: 4×
 * larger gets about all the detail the model has. A larger one is drawn at its own size, pixel for pixel, as long as the
 * model can draw it in one call; past that it is drawn as large as the model can, but 4× smaller would lose more than it
 * gains, so past that it goes in tiles.
 */
const MIN_SCALE = 0.25
const MAX_SCALE = 4

/**
 * The engine calls that redraw a picture of `input`'s size: all of it when `mask` (the box of what the mask redraws)
 * is null, else that box and the context around it. A blocker instead when the picture is too large to make at all.
 */
export function redrawPlan(input: Size, mask: Box | null, limits: EngineLimits): Pass[] | string {
  const blocker = sizeBlocker(input)
  if (blocker) return blocker
  const onGrid = (n: number) => Math.max(limits.grid, Math.ceil(n / limits.grid) * limits.grid)
  const fits = (s: Size) => s.width <= limits.maxSide && s.height <= limits.maxSide && s.width * s.height <= limits.maxPixels
  if (!mask) {
    const box = { x: 0, y: 0, width: input.width, height: input.height }
    const size = { width: onGrid(box.width), height: onGrid(box.height) }
    // A whole picture is drawn at its own size, not toward the native one: drawing it larger and scaling it down adds
    // nothing, and drawing it smaller loses the detail an upscale is for.
    return fits(size) ? [{ box, size }] : tiles(box, limits)
  }
  // The engine sees what surrounds the mask, so what it draws fits in: a third of the region on each side, at least 64.
  const pad = Math.max(64, Math.round(Math.min(mask.width, mask.height) / 3))
  const [x, y] = [Math.max(0, mask.x - pad), Math.max(0, mask.y - pad)]
  const box = {
    x,
    y,
    width: Math.min(input.width, mask.x + mask.width + pad) - x,
    height: Math.min(input.height, mask.y + mask.height + pad) - y,
  }
  const area = box.width * box.height
  const scale = Math.min(
    Math.max(1, Math.min(MAX_SCALE, Math.sqrt(limits.native / area))),
    limits.maxSide / Math.max(box.width, box.height),
    Math.sqrt(limits.maxPixels / area),
  )
  if (scale < MIN_SCALE) return tiles(box, limits)
  const whole = { width: onGrid(box.width), height: onGrid(box.height) }
  if (scale === 1 && fits(whole)) return [{ box, size: whole }]
  const round = (n: number) => Math.max(limits.grid, Math.round((n * scale) / limits.grid) * limits.grid)
  const floor = (n: number) => Math.max(limits.grid, Math.floor((n * scale) / limits.grid) * limits.grid)
  const size = { width: round(box.width), height: round(box.height) }
  return [{ box, size: fits(size) ? size : { width: floor(box.width), height: floor(box.height) } }]
}

/**
 * `area` in tiles of about the native size, in rows from the top left. Neighbours overlap by an eighth of a tile, at
 * least 64 px (at most half a tile, for a model that draws tiny pictures), which is what the fade between them needs to
 * hide the seam; the tiles are spread evenly, so each overlap is at least that.
 */
function tiles(area: Box, limits: EngineLimits): Pass[] {
  const down = (n: number) => Math.max(limits.grid, Math.floor(n / limits.grid) * limits.grid)
  const side = Math.min(down(Math.sqrt(limits.native)), down(limits.maxSide), down(Math.sqrt(limits.maxPixels)))
  const overlap = Math.min(Math.max(64, Math.round(side / 8)), Math.floor(side / 2))
  const starts = (length: number) => {
    if (length <= side) return [0]
    const n = Math.ceil((length - overlap) / (side - overlap))
    return Array.from({ length: n }, (_, i) => Math.round((i * (length - side)) / (n - 1)))
  }
  const [width, height] = [Math.min(side, area.width), Math.min(side, area.height)]
  const size = { width: Math.ceil(width / limits.grid) * limits.grid, height: Math.ceil(height / limits.grid) * limits.grid }
  return starts(area.height).flatMap((y) => starts(area.width).map((x) => ({ box: { x: area.x + x, y: area.y + y, width, height }, size })))
}

/** The box of what `mask` redraws: its pixels that are not black. Null when it redraws nothing. */
function maskBox(mask: Bitmap): Box | null {
  let [left, top, right, bottom] = [mask.width, mask.height, -1, -1]
  for (let y = 0; y < mask.height; y++) {
    for (let x = 0; x < mask.width; x++) {
      if (!mask.data[(y * mask.width + x) * 4]) continue
      left = Math.min(left, x)
      right = Math.max(right, x)
      top = Math.min(top, y)
      bottom = Math.max(bottom, y)
    }
  }
  return right < 0 ? null : { x: left, y: top, width: right - left + 1, height: bottom - top + 1 }
}

/** The engine calls that redraw a picture of `input`'s size where `mask` (its size) is not black, or all of it. */
export function redrawPasses(input: Size, mask: Bitmap | null, limits: EngineLimits): Pass[] | string {
  if (!mask) return redrawPlan(input, null, limits)
  const box = maskBox(mask)
  return box ? redrawPlan(input, box, limits) : []
}

/** What a redraw asks of one engine call. */
export interface EngineAsk {
  prompt: string
  /** How far the new picture may move from the old, 0–1. */
  strength: number
  /** Null lets the engine pick one. */
  seed: number | null
  /** A control image of this kind, the init picture itself, which the engine uses when it has an adapter for it. */
  control?: { kind: string; strength: number }
}

export interface Redrawn {
  bitmap: Bitmap
  seed?: number
  cost?: Cost
}

/**
 * One engine call: `init` drawn again where `mask` is white (all of it with no mask), at `init`'s size. Returns the
 * picture, the seed used and what it cost, and reports its progress on the way.
 */
export type Engine = (init: Bitmap, mask: Bitmap | null, ask: EngineAsk, progress: (p: Progress) => void) => Promise<Redrawn>

export interface RedrawSpec extends Omit<EngineAsk, 'control'> {
  input: Bitmap
  /** Where to draw, white over black and `input`'s size, mixing between where gray; null draws all of it. */
  mask: Bitmap | null
  /** How many different pictures to draw, each with the next seed; one when left out. */
  count?: number
}

/**
 * How much a tile follows its own pixels as a tile control: enough to keep each tile to what the picture shows there,
 * where its prompt describes the whole picture, while leaving the detail the upscale is for.
 */
const TILE_CONTROL = 0.5

/** `spec.input` drawn again, as many times as `spec.count` asks. */
export async function redraw(
  spec: RedrawSpec,
  tools: { codec: Codec; engine: Engine; limits: EngineLimits; progress(p: Progress & { fraction: number }): void },
): Promise<Redrawn[]> {
  const { input, mask, count = 1 } = spec
  if (mask && (mask.width !== input.width || mask.height !== input.height)) {
    throw new Error(`遮罩是 ${mask.width}×${mask.height}，图片是 ${input.width}×${input.height}`)
  }
  const plan = redrawPasses(input, mask, tools.limits)
  if (typeof plan === 'string') throw new Error(plan)
  const total = count * plan.length
  const variants: Redrawn[] = []
  for (let i = 0; i < count; i++) {
    // A seed the engine picks for the first call is kept for the others, so every tile of a variant draws alike.
    let seed = spec.seed === null ? null : (spec.seed + i) % 2 ** 32
    const canvas = { ...input, data: new Uint8Array(input.data) }
    const costs: Cost[] = []
    for (const [k, pass] of plan.entries()) {
      const done = i * plan.length + k
      let last = 0
      const progress = (p: Progress) => {
        last = p.fraction ?? last
        tools.progress({ ...p, fraction: (done + Math.max(0, Math.min(1, last))) / total })
      }
      const ask: EngineAsk = {
        prompt: spec.prompt,
        strength: spec.strength,
        seed,
        ...(plan.length > 1 ? { control: { kind: 'tile', strength: TILE_CONTROL } } : {}),
      }
      const drawn = await drawPass(canvas, mask, pass, plan.slice(0, k), ask, { ...tools, progress })
      seed ??= drawn.seed ?? null
      if (drawn.cost) costs.push(drawn.cost)
    }
    // One redraw's calls all go to one model, which charges in one currency.
    const cost = sumCosts(costs)[0]
    variants.push({ bitmap: canvas, ...(seed === null ? {} : { seed }), ...(cost ? { cost } : {}) })
  }
  return variants
}

/**
 * How far the engine may draw past the mask, as shares of the shorter side it draws. Like Krita's AI Diffusion, the
 * mask the engine gets is grown a little, so the edge of what it draws is not the edge of the mask, and feathered in
 * proportion to strength: new content needs room to fade into what is there, a light refinement barely changes it.
 */
const GROW = 0.01
const FEATHER = 0.04

/** The mask an engine call gets: `mask` fully white a little past its own edge, then fading out over the feather. */
function denoiseMask(mask: Bitmap, strength: number): Bitmap {
  const side = Math.min(mask.width, mask.height)
  const feather = Math.round(FEATHER * strength * side)
  return blurred(grown(mask, Math.max(1, Math.round(GROW * side)) + feather), feather)
}

/**
 * Runs one pass on `canvas` and puts what it drew back in place. Where `mask` is given, only what it lets through
 * changes, with the drawn picture's tone moved onto the kept one's; where earlier passes overlap this one, it fades in
 * from them.
 */
async function drawPass(
  canvas: Bitmap,
  mask: Bitmap | null,
  { box, size }: Pass,
  before: Pass[],
  ask: EngineAsk,
  tools: { codec: Codec; engine: Engine; limits: EngineLimits; progress(p: Progress): void },
): Promise<Redrawn> {
  const g = tools.limits.grid
  const scaled = size.width !== Math.max(g, Math.ceil(box.width / g) * g) || size.height !== Math.max(g, Math.ceil(box.height / g) * g)
  // Unscaled, a part is padded out to the grid and cut back after, so it is never resampled.
  const toEngine = (b: Bitmap) => (scaled ? tools.codec.resize(b, size.width, size.height) : Promise.resolve(padded(b, size)))
  const kept = crop(canvas, box)
  const init = await toEngine(kept)
  const blendMask = mask && crop(mask, box)
  const denoise = blendMask && denoiseMask(await toEngine(blendMask), ask.strength)
  const drawn = await tools.engine(init, denoise, ask, tools.progress)
  const { width, height } = drawn.bitmap
  if (width !== size.width || height !== size.height)
    throw new Error(`引擎画出的图是 ${width}×${height}，要的是 ${size.width}×${size.height}`)
  const toned = denoise ? matchTone(init, drawn.bitmap, denoise) : drawn.bitmap
  const back = scaled ? await tools.codec.resize(toned, box.width, box.height) : cut(toned, box)
  // Raster order: only the tiles to the left and above are drawn yet, and this one fades in across its overlap with them.
  const overlap = (axis: 'x' | 'y', length: 'width' | 'height', across: 'x' | 'y', span: 'width' | 'height') =>
    Math.max(
      0,
      ...before
        .filter((p) => p.box[axis] < box[axis] && p.box[across] < box[across] + box[span] && box[across] < p.box[across] + p.box[span])
        .map((p) => p.box[axis] + p.box[length] - box[axis]),
    )
  paste(canvas, blendMask ? blend(kept, back, blendMask) : back, box, {
    left: overlap('x', 'width', 'y', 'height'),
    top: overlap('y', 'height', 'x', 'width'),
  })
  return drawn
}
