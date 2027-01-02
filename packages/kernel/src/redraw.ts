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
 * An instruction edit (`instruct`) goes the same way to a model that changes a picture as words say: it gets the region
 * as a reference picture rather than one to redraw from, so it never goes in tiles, and since such a model drifts in
 * identity and tone even where nothing was asked, what it draws is blended back through the mask like a redraw.
 *
 * Some such models redraw a part, take a thing out or fill new margins when the picture they get is marked (`Shown`),
 * since they take no mask. What they are shown is a wish to them rather than a border, so what goes back is what they
 * changed there, whole (putBack.ts), and not what the mask lets through.
 *
 * An erase (`erase`) hands the picture whole to a model that fills in what a mask marks from what is round it, since how
 * much of that it looks at is the model's own matter, and puts back only what was marked and a soft edge round it.
 *
 * The plan of engine calls is computed apart from running them, so an estimate counts exactly the calls a run makes.
 */
import { setImmediate as turn } from 'node:timers/promises'
import type { Cost, Limits, Progress, SelectionWay } from '@picreation/plugin-api'
import {
  blend,
  blurred,
  copied,
  crop,
  cut,
  grown,
  inBands,
  matchTone,
  outlined,
  padded,
  paste,
  shaped,
  shapeOf,
  solid,
  spread,
  toneCell,
  type Bitmap,
  type Codec,
} from './edits'
import { type Colour, farthestFrom, groundFor, laidOn } from './keyGround'
import { DOUBTFUL, type PutBack, type Sure, putBack, smaller, widened, wider } from './putBack'
import { sumCosts } from './shared/image'
import { sizeBlocker, type Box, type Size } from './shared/steps'

/** What a model draws well and at most in one call. */
export interface EngineLimits {
  /** The pixels it draws best at. */
  native: number
  maxPixels: number
  maxInpaintPixels?: number
  maxSide: number
  /** Its sizes are multiples of this. */
  grid: number
}

/**
 * The limits a model declares in its catalog, and for what it leaves out what SDXL and Flux models do: about a
 * megapixel natively, at most 4.2 MP and 4096 on a side, on a grid of 16.
 */
export function engineLimits(limits?: Limits): EngineLimits {
  const { pixels, side = 4096, grid = 16 } = limits ?? {}
  return {
    native: pixels?.native ?? 1024 * 1024,
    maxPixels: pixels?.max ?? 4.2e6,
    ...(pixels?.inpaint === undefined ? {} : { maxInpaintPixels: pixels.inpaint }),
    maxSide: side,
    grid,
  }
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
  const box = around(input, mask)
  const masked =
    limits.maxInpaintPixels !== undefined && limits.maxInpaintPixels < limits.maxPixels
      ? { ...limits, maxPixels: limits.maxInpaintPixels }
      : limits
  const scale = scaleOf(box, masked)
  if (scale < MIN_SCALE) return tiles(box, masked)
  return [{ box, size: drawnSize(box, scale, masked) }]
}

/** How much of what surrounds a mask the engine sees on each side, so that what it draws fits in: a share of the mask's shorter side. */
const CONTEXT = 1 / 3

/** The part of a picture of `input`'s size an engine draws for `mask`: the mask's box and what surrounds it. */
function around(input: Size, mask: Box): Box {
  const pad = Math.max(64, Math.round(Math.min(mask.width, mask.height) * CONTEXT))
  const [x, y] = [Math.max(0, mask.x - pad), Math.max(0, mask.y - pad)]
  return {
    x,
    y,
    width: Math.min(input.width, mask.x + mask.width + pad) - x,
    height: Math.min(input.height, mask.y + mask.height + pad) - y,
  }
}

/**
 * How far `box` is scaled to be drawn in one call: toward the native size when it is smaller (4× at most), 1 while it
 * is within the limits, and down to them when it is past.
 */
function scaleOf(box: Size, limits: EngineLimits): number {
  const area = box.width * box.height
  return Math.min(
    Math.max(1, Math.min(MAX_SCALE, Math.sqrt(limits.native / area))),
    limits.maxSide / Math.max(box.width, box.height),
    Math.sqrt(limits.maxPixels / area),
  )
}

/** `box` drawn at `scale`: at its own size rounded up onto the grid when it is not scaled and that fits, else see `scaledSize`. */
function drawnSize(box: Size, scale: number, limits: EngineLimits): Size {
  const onGrid = (n: number) => Math.max(limits.grid, Math.ceil(n / limits.grid) * limits.grid)
  const whole = { width: onGrid(box.width), height: onGrid(box.height) }
  const fits = whole.width <= limits.maxSide && whole.height <= limits.maxSide && whole.width * whole.height <= limits.maxPixels
  return scale === 1 && fits ? whole : scaledSize(box, scale, limits)
}

/** `box` scaled by `scale` onto the grid: to the nearest size there, or the one below where that is past the limits. */
function scaledSize(box: Size, scale: number, limits: EngineLimits): Size {
  const fits = (s: Size) => s.width <= limits.maxSide && s.height <= limits.maxSide && s.width * s.height <= limits.maxPixels
  const round = (n: number) => Math.max(limits.grid, Math.round((n * scale) / limits.grid) * limits.grid)
  const floor = (n: number) => Math.max(limits.grid, Math.floor((n * scale) / limits.grid) * limits.grid)
  const size = { width: round(box.width), height: round(box.height) }
  return fits(size) ? size : { width: floor(box.width), height: floor(box.height) }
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
export function maskBox(mask: Bitmap): Box | null {
  const { width, height, data } = mask
  let [left, top, right, bottom] = [width, height, -1, -1]
  for (let y = 0; y < height; y++) {
    const row = y * width * 4
    let first = 0
    while (first < width && !data[row + first * 4]) first++
    if (first === width) continue
    let last = width - 1
    while (!data[row + last * 4]) last--
    left = Math.min(left, first)
    right = Math.max(right, last)
    top = Math.min(top, y)
    bottom = y
  }
  return right < 0 ? null : { x: left, y: top, width: right - left + 1, height: bottom - top + 1 }
}

/** Why `mask` does not go with the picture it is for, of size `input`, as when that has changed since; null when it does. */
export const maskIssue = (input: Size, mask: Size): string | null =>
  mask.width === input.width && mask.height === input.height
    ? null
    : `蒙版是 ${mask.width}×${mask.height}，图片是 ${input.width}×${input.height}：请重新绘制蒙版`

function checkMask(input: Size, mask: Size): void {
  const issue = maskIssue(input, mask)
  if (issue) throw new Error(issue)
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
  /** What may be wrong with it, in words for the person. */
  note?: string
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
  /**
   * How far what is drawn fades into the picture past the mask's edge, as a share of the shorter side of the part drawn
   * (`MAX_FEATHER` at most); 0 and left out change exactly what the mask says.
   */
  feather?: number
  /** How many different pictures to draw, each with the next seed; one when left out. */
  count?: number
}

/**
 * How much a tile follows its own pixels as a tile control: enough to keep each tile to what the picture shows there,
 * where its prompt describes the whole picture, while leaving the detail the upscale is for.
 */
const TILE_CONTROL = 0.5

/**
 * Progress of call `index` of `count` made one after another, as progress of them all: its share, and the time left in
 * them, the rest of this call and each call after it taking as long as this one looks to.
 */
export function wholeRun<P extends { fraction: number; etaSeconds?: number }>(
  now: P,
  elapsedSeconds: number,
  index: number,
  count: number,
): P {
  const fraction = Math.max(0, Math.min(1, now.fraction))
  const after = count - index - 1
  return {
    ...now,
    fraction: (index + fraction) / count,
    ...(now.etaSeconds === undefined ? {} : { etaSeconds: now.etaSeconds + after * (elapsedSeconds + now.etaSeconds) }),
  }
}

/** What `notes` say of one picture, each thing once, as every call for it may say the same; nothing when none says any. */
export function noted(notes: Iterable<string | undefined>): { note?: string } {
  const said = [...new Set(notes)].filter((note) => note)
  return said.length ? { note: said.join('；') } : {}
}

/** `spec.input` drawn again, as many times as `spec.count` asks. */
export async function redraw(
  spec: RedrawSpec,
  tools: { codec: Codec; engine: Engine; limits: EngineLimits; progress(p: Progress & { fraction: number }): void },
): Promise<Redrawn[]> {
  const { input, mask, count = 1, feather = 0 } = spec
  if (mask) checkMask(input, mask)
  const plan = redrawPasses(input, mask, tools.limits)
  if (typeof plan === 'string') throw new Error(plan)
  const masks = mask && (await masksFor(mask, plan, spec.strength, feather))
  const total = count * plan.length
  const variants: Redrawn[] = []
  for (let i = 0; i < count; i++) {
    // A seed the engine picks for the first call is kept for the others, so every tile of a variant draws alike.
    let seed = spec.seed === null ? null : (spec.seed + i) % 2 ** 32
    const canvas = { ...input, data: new Uint8Array(input.data) }
    const costs: Cost[] = []
    const notes: (string | undefined)[] = []
    for (const [k, pass] of plan.entries()) {
      const done = i * plan.length + k
      const started = performance.now()
      let last = 0
      // The engine's time left is of this call alone; the variants and tiles after it take about as long each.
      const progress = (p: Progress) => {
        last = p.fraction ?? last
        tools.progress(wholeRun({ ...p, fraction: last }, (performance.now() - started) / 1000, done, total))
      }
      const ask: EngineAsk = {
        prompt: spec.prompt,
        strength: spec.strength,
        seed,
        ...(plan.length > 1 ? { control: { kind: 'tile', strength: TILE_CONTROL } } : {}),
      }
      const drawn = await drawPass(input, canvas, masks && masks(pass.box), pass, plan.slice(0, k), ask, {
        ...tools,
        progress,
      })
      seed ??= drawn.seed ?? null
      if (drawn.cost) costs.push(drawn.cost)
      notes.push(drawn.note)
    }
    // One redraw's calls all go to one model, which charges in one currency.
    const cost = sumCosts(costs)[0]
    variants.push({ bitmap: canvas, ...(seed === null ? {} : { seed }), ...(cost ? { cost } : {}), ...noted(notes) })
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

/** The widest `RedrawSpec.feather`: the part drawn goes past the mask by at least this share of it (`around`). */
export const MAX_FEATHER = 0.2

const shorter = ({ width, height }: Size) => Math.min(width, height)

/** Grow and blur at least as far as the blend, so there is something drawn to fade into the picture. */
async function denoiseMask(mask: Bitmap, strength: number, reach: number, side = shorter(mask)): Promise<Bitmap> {
  const feather = Math.round(Math.max(FEATHER * strength * side, reach))
  return blurred(await grown(mask, Math.max(1, Math.round(GROW * side)) + feather), feather)
}

/**
 * An engine may cut its mask at 127. Lift just the pixels it would skip inside the fade, keeping the soft mask elsewhere.
 * Check the footprint of each engine pixel in the blend: resampling the gray can lose a thin mark when drawing smaller.
 */
async function coverBlend(denoise: Bitmap, through: Bitmap, scaled: boolean): Promise<void> {
  const { width, height } = scaled ? denoise : through
  const used = (x: number, y: number) => {
    if (!scaled) return !!through.data[(y * width + x) * 4]
    const right = Math.ceil(((x + 1) * through.width) / width)
    const bottom = Math.ceil(((y + 1) * through.height) / height)
    for (let v = Math.floor((y * through.height) / height); v < bottom; v++)
      for (let u = Math.floor((x * through.width) / width); u < right; u++) if (through.data[(v * through.width + u) * 4]) return true
    return false
  }
  const { data } = denoise
  await inBands(height, width, (from, to) => {
    for (let y = from; y < to; y++)
      for (let x = 0, i = y * denoise.width * 4; x < width; x++, i += 4)
        if (data[i]! < 128 && used(x, y)) data[i] = data[i + 1] = data[i + 2] = 128
  })
}

type Masks = { through: Bitmap } & ({ raw: Bitmap; reach: number } | { denoise: Bitmap })

/** The blend fades outwards only: what the paint marks is to go, and must not show through. */
async function masksFor(mask: Bitmap, plan: Pass[], strength: number, feather: number): Promise<(box: Box) => Masks> {
  const first = plan[0]
  if (!first || !feather)
    return (box) => {
      const raw = crop(mask, box)
      return { raw, through: raw, reach: 0 }
    }

  // Passes run from top left to bottom right. Measure the fade once, in pixels of the whole region, before any scaling.
  const { x, y } = first.box
  const last = plan.at(-1)!.box
  const area = { x, y, width: last.x + last.width - x, height: last.y + last.height - y }
  const raw = area.width === mask.width && area.height === mask.height ? mask : crop(mask, area)
  const reach = (feather * shorter(area)) / 2
  const radius = Math.round(reach)
  const through = radius ? await blurred(await grown(raw, radius), radius) : raw
  // The two box blurs reach one pixel farther for an odd radius. Keep the paint without widening the fade.
  if (radius % 2)
    await inBands(raw.height, raw.width, (from, to) => {
      const { data } = through
      for (let i = from * raw.width * 4; i < to * raw.width * 4; i += 4)
        if (data[i]! < raw.data[i]!) data[i] = data[i + 1] = data[i + 2] = raw.data[i]!
    })
  if (plan.length === 1) return () => ({ raw, through, reach })

  // A fade can reach a tile that sees none of the paint. Grow both masks before cutting them into tiles.
  const denoise = await denoiseMask(raw, strength, reach, shorter(first.size))
  return (box) => {
    const tile = { ...box, x: box.x - x, y: box.y - y }
    return { through: crop(through, tile), denoise: crop(denoise, tile) }
  }
}

/**
 * Runs one pass on `canvas` and puts what it drew back in place. Where `masks` are given, only what they let through
 * changes, with the drawn picture's tone moved onto the kept one's; where earlier passes overlap this one, it fades in
 * from them.
 */
async function drawPass(
  input: Bitmap,
  canvas: Bitmap,
  masks: Masks | null,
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
  const denoise =
    masks &&
    ('denoise' in masks
      ? padded(masks.denoise, size)
      : await denoiseMask(await toEngine(masks.raw), ask.strength, masks.reach * (scaled ? shorter(size) / shorter(box) : 1)))
  const feathered = masks && ('denoise' in masks || masks.reach > 0)
  if (feathered && denoise) await coverBlend(denoise, masks.through, scaled)
  const drawn = await tools.engine(init, denoise, ask, tools.progress)
  const { width, height } = drawn.bitmap
  if (width !== size.width || height !== size.height)
    throw new Error(`引擎画出的图是 ${width}×${height}，要的是 ${size.width}×${size.height}`)
  const toned = denoise ? await matchTone(init, drawn.bitmap, denoise) : drawn.bitmap
  const back = scaled ? await tools.codec.resize(toned, box.width, box.height) : cut(toned, box)
  // Raster order: only the tiles to the left and above are drawn yet, and this one fades in across its overlap with them.
  const overlap = (axis: 'x' | 'y', length: 'width' | 'height', across: 'x' | 'y', span: 'width' | 'height') =>
    Math.max(
      0,
      ...before
        .filter((p) => p.box[axis] < box[axis] && p.box[across] < box[across] + box[span] && box[across] < p.box[across] + p.box[span])
        .map((p) => p.box[axis] + p.box[length] - box[axis]),
    )
  // The engine sees earlier tiles, but blending against them again would darken or strengthen the fade at every overlap.
  const base = feathered && before.length ? crop(input, box) : kept
  paste(canvas, masks ? await blend(base, back, masks.through) : back, box, {
    left: overlap('x', 'width', 'y', 'height'),
    top: overlap('y', 'height', 'x', 'width'),
  })
  return drawn
}

const MEGAPIXEL = 2 ** 20

/**
 * How a model that takes no mask learns which part of a picture to change, and with that how its answer goes back: `as`,
 * `colour` and `words` mark the part, and without them the instruction alone says what to do, to a part the model sees
 * as it is.
 */
export interface Shown extends Partial<SelectionWay> {
  /** The mask marks the margins of a picture made wider, which stays as it was. */
  margins?: true
  /** The mask marks what is to go, so of a cut-out less may show there than did. */
  erased?: true
}

/**
 * How far past a thing it is painted over, how wide a line round it is, and over what width a window's result fades into
 * the picture, in pixels of a picture of a megapixel. All as the pictures were made that such models were judged by, as
 * are the sizes of a window (`windowOn`).
 */
const LOOSE = 30
const LINE = 5
const FADE = 24
/**
 * A thing is painted over with its dents filled, or the model paints one of its shape again. What fills less of that
 * than this is no such thing: hair round a face, a ring or a frame would take what it surrounds with it.
 */
const FILLS = 2 / 3
/**
 * A model that leaves a mark, or a patch of it, gives it back in one even colour (`even`, in levels) up to `near` levels
 * off its own: such patches took 3 to 86 % of the margins klein was to fill (2026-12-22). A scene in magenta light has as
 * near a colour, but not evenly: at most 5 % of it is. So more than `share` of what was marked may be a mark left. A flat
 * sign or a ground of such a colour, rightly made, looks the same, so that is only ever said of a picture.
 *
 * Where nothing new is asked for, a haze of the mark's hue counts too, a pixel from `tinge` levels on (`tingeOf`),
 * unless the rest of the picture has more than `known` of that hue, as a few roses in it (at most 0.0001 of those
 * judged had). So 27 of the 29 marks klein left were found, against 22 by the even colour alone, and none in the other
 * 235 answers (2026-12-24). Of a thing that was asked for, the hue says nothing.
 */
const LEFT = { near: 80, even: 8, share: 0.1, tinge: 40, known: 0.001 }

/** How much larger than its native size a picture still goes to the model whole. */
const WHOLE = 1.1

/** The part of a picture of `input`'s size a model is shown for a selection in `mask`: 2.5 times as wide, on which the model draws at its best. */
function windowOn(input: Size, mask: Box, limits: EngineLimits): Box {
  if (input.width * input.height <= WHOLE * limits.native) return { x: 0, y: 0, width: input.width, height: input.height }
  const side = Math.round(Math.max(Math.sqrt(limits.native) / 2, 2.5 * Math.max(mask.width, mask.height)))
  const [width, height] = [Math.min(side, input.width), Math.min(side, input.height)]
  const from = (start: number, length: number, of: number, all: number) =>
    Math.max(0, Math.min(all - of, Math.round(start + (length - of) / 2)))
  return { x: from(mask.x, mask.width, width, input.width), y: from(mask.y, mask.height, height, input.height), width, height }
}

/** For each row the leftmost pixel of the smallest shape without dents round one whose rows start at `starts`; Infinity where it has none. */
function undented(starts: number[]): number[] {
  const corners: { x: number; y: number }[] = []
  for (const [y, x] of starts.entries()) {
    if (x === Infinity) continue
    for (let last = corners.at(-1), before = corners.at(-2); last && before; last = corners.at(-1), before = corners.at(-2)) {
      // Still a corner when it sticks out of the line from the one before it to this one.
      if ((last.x - before.x) * (y - before.y) < (x - before.x) * (last.y - before.y)) break
      corners.pop()
    }
    corners.push({ x, y })
  }
  const rows = starts.map(() => Infinity)
  for (const [i, { x, y }] of corners.entries()) {
    rows[y] = x
    const next = corners[i + 1]
    for (let at = y + 1; next && at < next.y; at++) rows[at] = x + ((next.x - x) * (at - y)) / (next.y - y)
  }
  return rows
}

/** What is painted over for what is white in `part`: a loose shape, so that neither an edge nor the outline of a thing is left. */
async function loose(part: Bitmap, by: number): Promise<Uint8Array> {
  const { width, height } = part
  const hole = new Uint8Array(width * height)
  const things = partsOf(part, Math.ceil(by))
  await turn()
  // Each thing by itself: a shape round two would take in all between them.
  for (const box of things) {
    const starts: number[] = []
    const ends: number[] = []
    let marked = 0
    for (let y = box.y; y < box.y + box.height; y++) {
      let [first, last] = [Infinity, -Infinity]
      for (let x = box.x; x < box.x + box.width; x++) {
        if (!part.data[(y * width + x) * 4]) continue
        hole[y * width + x] = 1
        first = Math.min(first, x)
        last = x
        marked++
      }
      starts.push(first)
      ends.push(-last)
    }
    const right = undented(ends)
    const rows = undented(starts).map((from, i): [number, number] => [Math.ceil(from), Math.floor(-(right[i] ?? 0))])
    const area = rows.reduce((sum, [from, to]) => (from === Infinity ? sum : sum + to - from + 1), 0)
    if (marked < FILLS * area) continue
    for (const [i, [from, to]] of rows.entries()) {
      const row = (box.y + i) * width
      if (from !== Infinity) hole.fill(1, row + from, row + to + 1)
    }
  }
  await turn()
  return wider(hole, by, part)
}

/** `mask`, white over black, at `size`: white wherever any of what a pixel stands for is, or a line thinner than one would be lost. */
async function maskAt(codec: Codec, mask: Bitmap, size: Size): Promise<Bitmap> {
  const least = { width: Math.min(size.width, mask.width), height: Math.min(size.height, mask.height) }
  const [white] = await smaller(mask, least, [0])
  const any = new Uint8Array(white!.length * 4)
  for (let i = 0; i < white!.length; i++) {
    any[i * 4] = any[i * 4 + 1] = any[i * 4 + 2] = white![i] ? 255 : 0
    any[i * 4 + 3] = 255
  }
  return solid(await resized(codec, { ...least, data: any }, size), 128)
}

/** The red, green and blue of `colour`, #rrggbb. */
const rgb = (colour: string) => [1, 3, 5].map((at) => parseInt(colour.slice(at, at + 2), 16))

/**
 * `picture` with `part`, white over black and its size, marked as `shown` says, what of it the model is to change, in
 * the same way, and 1 for each pixel that got the mark's colour.
 */
async function marked(
  picture: Bitmap,
  part: Bitmap,
  { as, colour = '', margins }: Shown,
): Promise<{ picture: Bitmap; hole: Bitmap; painted?: Uint8Array }> {
  if (!as) return { picture, hole: part }
  const px = Math.sqrt((picture.width * picture.height) / MEGAPIXEL)
  const own = new Uint8Array(part.data.length / 4)
  for (let i = 0; i < own.length; i++) if (part.data[i * 4]) own[i] = 1
  const hole = margins ? own : await (as === 'fill' ? loose(part, LOOSE * px) : wider(own, LINE * px, part))
  const [shown, gone] = [new Uint8Array(picture.data), new Uint8Array(part.data)]
  const painted = new Uint8Array(hole.length)
  const paint = Uint8Array.of(...rgb(colour), 255)
  await inBands(picture.height, picture.width, (from, to) => {
    for (let i = from * picture.width; i < to * picture.width; i++) {
      if (!hole[i]) continue
      gone.fill(255, i * 4, i * 4 + 4)
      if (as === 'outline' && own[i]) continue
      painted[i] = 1
      shown.set(paint, i * 4)
    }
  })
  return { picture: { ...picture, data: shown }, hole: { ...part, data: gone }, painted }
}

/** How much stronger the weakest colour the `mark` is full of is in pixel `i` than the strongest it has none of. */
function tingeOf({ data }: Bitmap, i: number, mark: number[]): number {
  let [full, none] = [255, 0]
  for (let n = 0; n < 3; n++) {
    const level = data[i * 4 + n]!
    if (mark[n] === 255) full = Math.min(full, level)
    else if (mark[n] === 0) none = Math.max(none, level)
  }
  return full - none
}

/** The share of the mark's hue where it was `painted` on `picture`, in the answer `made`; none when the rest of the picture has that hue itself. */
async function tinged(made: Bitmap, picture: Bitmap, painted: Uint8Array, mark: number[]): Promise<number> {
  let [inside, tinge, outside, known] = [0, 0, 0, 0]
  await inBands(made.height, made.width, (from, to) => {
    for (let i = from * made.width; i < to * made.width; i++) {
      if (painted[i]) {
        inside++
        if (tingeOf(made, i, mark) >= LEFT.tinge) tinge++
      } else {
        outside++
        if (tingeOf(picture, i, mark) >= LEFT.tinge) known++
      }
    }
  })
  return known > LEFT.known * outside ? 0 : tinge && tinge / inside
}

/**
 * How much of the mark in `colour` still seems to be in `made`, as a share of where it was `painted` on `picture`, which
 * the model was given (`LEFT`).
 */
async function unfilled(made: Bitmap, picture: Bitmap, painted: Uint8Array, { colour = '', margins, erased }: Shown): Promise<number> {
  const mark = rgb(colour)
  const within = (i: number, [r = 0, g = 0, b = 0]: number[], by: number) =>
    Math.abs(made.data[i * 4]! - r) <= by && Math.abs(made.data[i * 4 + 1]! - g) <= by && Math.abs(made.data[i * 4 + 2]! - b) <= by
  const each = (visit: (i: number) => void) =>
    inBands(made.height, made.width, (from, to) => {
      for (let i = from * made.width; i < to * made.width; i++) if (painted[i] && within(i, mark, LEFT.near)) visit(i)
    })
  // How many of those near it have each level of each colour, for the middle of them.
  const levels = mark.map(() => new Uint32Array(256))
  let near = 0
  await each((i) => {
    near++
    for (let n = 0; n < 3; n++) levels[n]![made.data[i * 4 + n]!]!++
  })
  const middle = levels.map((count) => {
    let before = 0
    return count.findIndex((c) => (before += c) >= near / 2)
  })
  let even = 0
  await each((i) => {
    if (within(i, middle, LEFT.even)) even++
  })
  const share = even && even / painted.reduce((sum, v) => sum + v, 0)
  return margins || erased ? Math.max(share, await tinged(made, picture, painted, mark)) : share
}

/** `made` fading into `kept` along each side of the window `box` that lies inside a picture of `input`'s size, where a thing may reach out of it. */
async function faded(kept: Bitmap, made: Bitmap, box: Box, input: Size): Promise<Bitmap> {
  if (box.width === input.width && box.height === input.height) return made
  const over = FADE * Math.sqrt((box.width * box.height) / MEGAPIXEL)
  const ramp = (length: number, starts: boolean, ends: boolean) =>
    Array.from({ length }, (_, i) => Math.min(1, starts ? (i + 0.5) / over : 1, ends ? (length - i - 0.5) / over : 1))
  const across = ramp(box.width, box.x > 0, box.x + box.width < input.width)
  const down = ramp(box.height, box.y > 0, box.y + box.height < input.height)
  const through = { width: box.width, height: box.height, data: new Uint8Array(made.data.length) }
  await inBands(box.height, box.width, (from, to) => {
    for (let y = from; y < to; y++) {
      for (let x = 0; x < box.width; x++) through.data[(y * box.width + x) * 4] = 255 * Math.min(across[x] ?? 1, down[y] ?? 1)
    }
  })
  return blend(kept, made, through)
}

/** An instruction edit's one engine call, and when it draws the region smaller than it is, a note that says so. */
export interface InstructPlan {
  pass: Pass
  note?: string
}

/**
 * The engine call that edits a picture of `input`'s size as an instruction says: all of it when `mask` (the box of
 * what the mask changes) is null, else that box and the context around it. A model with a list of `sizes` draws at the
 * one nearest the region's shape, and of those the one nearest the size it would draw otherwise: the region scaled as
 * a masked redraw scales it. Past the model's limits the region is drawn smaller rather than in tiles, as each tile's
 * call would change what it shows by the words alone. A model the mask is `shown` to sees a window on it. A blocker
 * instead when the picture is too large to make at all.
 */
export function instructPlan(
  input: Size,
  mask: Box | null,
  limits: EngineLimits,
  sizes: Size[] = [],
  shown?: Shown,
): InstructPlan | string {
  const blocker = sizeBlocker(input)
  if (blocker) return blocker
  const part = shown?.margins ? null : mask
  const box = part ? (shown ? windowOn(input, part, limits) : around(input, part)) : { x: 0, y: 0, ...input }
  const scale = scaleOf(box, limits)
  const size = nearest(sizes, { width: box.width * scale, height: box.height * scale }) ?? drawnSize(box, scale, limits)
  // Smaller than the region rounded down onto the grid is a real loss; a few pixels less is the grid's rounding.
  const floor = (n: number) => Math.max(limits.grid, Math.floor(n / limits.grid) * limits.grid)
  if (size.width * size.height >= floor(box.width) * floor(box.height)) return { pass: { box, size } }
  return { pass: { box, size }, note: `模型一次画不了这么大，会按 ${size.width}×${size.height} 修改再放大回去，细节会少一些` }
}

/** Shapes within this much (as the log of their ratio) are one shape: a model's listed sizes are rounded to a grid. */
const SAME_SHAPE = 0.01

/** Of `sizes`, the one nearest `wanted`'s shape, and of those the nearest in pixels; undefined when there are none. */
function nearest(sizes: Size[], wanted: Size): Size | undefined {
  const shape = (s: Size) => Math.abs(Math.log(s.width / s.height / (wanted.width / wanted.height)))
  const pixels = (s: Size) => Math.abs(Math.log((s.width * s.height) / (wanted.width * wanted.height)))
  return sizes.reduce<Size | undefined>((best, s) => {
    if (!best) return s
    const d = shape(s) - shape(best)
    return d < -SAME_SHAPE || (d <= SAME_SHAPE && pixels(s) < pixels(best)) ? s : best
  }, undefined)
}

/**
 * One call of a model that edits from an instruction: `reference` changed as `ask.prompt` says, asked for at `size`.
 * The picture it answers may be of another size, as some models choose their own.
 */
export type InstructEngine = (
  reference: Bitmap,
  size: Size,
  ask: Pick<EngineAsk, 'prompt' | 'seed'>,
  progress: (p: Progress) => void,
) => Promise<Redrawn>

export interface InstructSpec extends Pick<EngineAsk, 'prompt' | 'seed'> {
  input: Bitmap
  /** What may change, white over black and `input`'s size, mixing between where gray; null lets all of it change. */
  mask: Bitmap | null
  /** How many different pictures to draw, each with the next seed; one when left out. */
  count?: number
}

/** `b` at `size`, itself when that is the size it has. */
const resized = (codec: Codec, b: Bitmap, size: Size): Promise<Bitmap> =>
  b.width === size.width && b.height === size.height ? Promise.resolve(b) : codec.resize(b, size.width, size.height)

/**
 * `spec.input` edited as `spec.prompt` says, as many times as `spec.count` asks, with the mask `shown` to the model; see
 * `instructPlan`. Where the model seems to have left the mark in, another seed is tried once with `free`, as its calls
 * cost nothing, and the picture with less of the mark is the result; if that still has some, it says so (`Redrawn.note`).
 * So is another ground, where a thing on a cut-out seems taken for the one it was drawn on. No picture is drawn a third
 * time, and what is in doubt still stays solid.
 */
export async function instruct(
  spec: InstructSpec,
  tools: {
    codec: Codec
    engine: InstructEngine
    limits: EngineLimits
    sizes?: Size[]
    shown?: Shown
    free?: boolean
    /** Whether the engine reads colours alone (`BackendCatalog.plainInputs`), so what is see-through has to be laid on one. */
    plain?: boolean
    progress(p: Progress & { fraction: number }): void
  },
): Promise<Redrawn[]> {
  const { input, mask, count = 1 } = spec
  const { shown, codec } = tools
  if (mask) checkMask(input, mask)
  const painted = mask && maskBox(mask)
  // A mask that lets nothing through changes nothing, as with a redraw.
  if (mask && !painted) return Array.from({ length: count }, () => ({ bitmap: { ...input, data: new Uint8Array(input.data) } }))
  const plan = instructPlan(input, painted, tools.limits, tools.sizes, shown)
  if (typeof plan === 'string') throw new Error(plan)
  const { box, size } = plan.pass
  // Nothing here writes on these, and a copy of all of a large photo would hold up everything else for a while.
  const within = (b: Bitmap) => (box.width === b.width && box.height === b.height ? b : crop(b, box))
  const kept = within(input)
  const blendMask = mask && within(mask)
  // What is taken out or added at the sides goes by what is round it, not by the ground.
  // On a colour a thing of its hue may need a second drawing to be told from it, so what costs by the run stays on white.
  const lays = tools.free && tools.plain && blendMask && !shown?.margins && !shown?.erased
  const ground = lays ? await groundFor(kept, spec.prompt) : null
  // The gray beside a margin is the old picture; of a selection all that is not black counts, as with an erase.
  const part = blendMask && shown && (await solid(blendMask, shown.margins ? 255 : 1))
  const small = part && (await maskAt(codec, part, size))
  const sent = async (on: Colour | null) => {
    const reference = await resized(codec, on ? await laidOn(kept, on) : kept, size)
    const seen = small && (await marked(reference, small, shown!))
    return { on, seen, picture: seen?.picture ?? reference }
  }
  const first = await sent(ground)
  const { seen } = first
  const hole = shown && seen && (shown.margins ? part : await solid(await resized(codec, seen.hole, box), 128))
  const prompt = (seen && shown?.words?.replaceAll('{prompt}', () => spec.prompt.trim())) ?? spec.prompt
  const variants: Redrawn[] = []
  for (let i = 0; i < count; i++) {
    const draw = async (at: number, { seen, picture } = first, phase?: string) => {
      const seed = spec.seed === null ? null : (spec.seed + at) % 2 ** 32
      const started = performance.now()
      const progress = (p: Progress) =>
        tools.progress(
          wholeRun({ ...(phase ? { phase } : {}), ...p, fraction: p.fraction ?? 0 }, (performance.now() - started) / 1000, i, count),
        )
      const drawn = await tools.engine(picture, size, { prompt, seed }, progress)
      const left = shown && seen?.painted ? await unfilled(await resized(codec, drawn.bitmap, size), seen.picture, seen.painted, shown) : 0
      return { drawn, seed, left }
    }
    let best = await draw(i)
    let again = !!tools.free
    if (best.left > LEFT.share && again) {
      again = false
      // With a seed no other picture of the set is asked for with. When this one fails, the first is there all the same.
      const other = await draw(i + count).catch(() => best)
      if (other.left <= best.left) best = other
    }
    const put = async ({ drawn }: typeof best, on: Colour | null, sure: Sure = {}) =>
      // Not shown the selection, the model may change what is round it too, which says nothing of the light in it.
      putBack(kept, await resized(codec, drawn.bitmap, box), hole ?? blendMask!, {
        ...(hole ? { erased: !!shown?.erased } : { within: true }),
        ...(on ? { on, sure } : {}),
      })
    let bitmap: Bitmap
    if (!blendMask || shown?.margins) {
      bitmap = await resized(codec, best.drawn.bitmap, box)
      if (blendMask) bitmap = await widened(kept, bitmap, hole!)
    } else {
      let [came, on, sure]: [PutBack, Colour | null, Sure] = [await put(best, ground), ground, {}]
      const { doubt } = came
      if (ground && again && doubt && doubt.share > DOUBTFUL) {
        // On another ground a thing of this one's hue is told for what it is. When that fails, the first is there all the same.
        const other = await sent(farthestFrom(doubt.colour, ground))
        const next = await draw(i, other, '换底色重画').catch(() => undefined)
        let then = next && (await put(next, other.on))
        if (next && then?.doubt) {
          // What was left out comes back as either ground, and smoke in the light of it; a thing of the one's colour does not.
          const { gone, lit, share } = then.doubt
          const agreed = { gone, lit: lit && doubt.lit && share > doubt.share / 2 }
          let and: Sure = {}
          if (agreed.lit || gone.some((v, i) => !!v && !!doubt.gone[i])) {
            ;[sure, and] = [agreed, { ...agreed, gone: doubt.gone }]
            ;[came, then] = [await put(best, ground, sure), await put(next, other.on, and)]
          }
          const [one, two] = [came.doubt!, then.doubt!]
          ;[sure, and] = [
            { ...sure, shades: two.places },
            { ...and, shades: one.places },
          ]
          const spoilt = next.left > Math.max(best.left, LEFT.share)
          if (!spoilt && two.share < one.share) [best, came, on, sure] = [next, then, other.on, and]
        }
      }
      if ((came.doubt?.share ?? 0) > DOUBTFUL) came = await put(best, on, { ...sure, whole: true })
      bitmap = came.bitmap
    }
    const { drawn, seed, left } = best
    if (blendMask) {
      const changed = hole ? await faded(kept, bitmap, box, input) : bitmap
      if (kept === input) bitmap = changed
      else {
        bitmap = await copied(input)
        paste(bitmap, changed, box, { left: 0, top: 0 })
      }
    }
    const used = drawn.seed ?? seed
    variants.push({
      bitmap,
      ...(used === null ? {} : { seed: used }),
      ...(drawn.cost ? { cost: drawn.cost } : {}),
      // With the seed the person fixed, trying again would make the same picture.
      ...noted([
        drawn.note,
        left > LEFT.share
          ? `${shown?.margins ? '新的部分' : '选区'}里可能残留标记色，可${spec.seed === null ? '重试或' : ''}换一个模型`
          : undefined,
      ]),
    })
  }
  return variants
}

/**
 * One call of a model that takes things out of a picture: `picture` with what is white in `hole` (its size, the rest
 * black) made up from what is round it. The picture it answers may be of another size, as some models choose their own.
 */
export type EraseEngine = (picture: Bitmap, hole: Bitmap) => Promise<Redrawn>

export interface EraseSpec {
  input: Bitmap
  /** What goes, `input`'s size: all of it that is not black, as a thing half gone would be a ghost. */
  mask: Bitmap
}

/**
 * How far past the mask an erase by a model that fills holes reaches, as a share of the picture's longer side: over the
 * first such width all goes, since a mask seldom takes in the last of a thing's edge and what is left of it shows as a
 * ghost, and over the next the picture fades back in.
 */
const RIM = 0.01

/**
 * The parts of a picture that a change to what `mask` marks can reach, `reach` pixels away at most, those that meet as
 * one. Each is worked on by itself: all of a photo, for two specks in its corners, would take longer than the model does.
 */
function partsOf(mask: Bitmap, reach: number): Box[] {
  // A grid is enough to tell them apart, and quick to go over.
  const cell = Math.ceil(Math.max(mask.width, mask.height) / 100)
  const across = Math.ceil(mask.width / cell)
  const marked = new Uint8Array(across * Math.ceil(mask.height / cell))
  for (let y = 0; y < mask.height; y++) {
    const row = Math.floor(y / cell) * across
    for (let x = 0; x < mask.width; x++) if (mask.data[(y * mask.width + x) * 4]) marked[row + Math.floor(x / cell)] = 1
  }
  let parts: Box[] = []
  for (const [g, any] of marked.entries()) {
    if (!any) continue
    const [x, y] = [Math.max(0, (g % across) * cell - reach), Math.max(0, Math.floor(g / across) * cell - reach)]
    let part: Box = {
      x,
      y,
      width: Math.min(mask.width, ((g % across) + 1) * cell + reach) - x,
      height: Math.min(mask.height, (Math.floor(g / across) + 1) * cell + reach) - y,
    }
    // Joined with those it meets it is larger, and may meet a further one.
    for (let met = meeting(parts, part); met.length > 0; met = meeting(parts, part)) {
      parts = parts.filter((other) => !met.includes(other))
      part = met.reduce(joined, part)
    }
    parts.push(part)
  }
  return parts
}

const meeting = (parts: Box[], a: Box) =>
  parts.filter((b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height)

function joined(a: Box, b: Box): Box {
  const [x, y] = [Math.min(a.x, b.x), Math.min(a.y, b.y)]
  return { x, y, width: Math.max(a.x + a.width, b.x + b.width) - x, height: Math.max(a.y + a.height, b.y + b.height) - y }
}

/** `input` without what `mask` marks. */
export async function erase({ input, mask }: EraseSpec, tools: { codec: Codec; engine: EraseEngine }): Promise<Redrawn> {
  checkMask(input, mask)
  const bitmap = { ...input, data: new Uint8Array(input.data) }
  const rim = Math.max(1, Math.round(RIM * Math.max(input.width, input.height)))
  const feather = Math.ceil(rim / 2)
  // Beyond the soft edge there has to be enough of the picture kept to tell its tone from.
  const parts = partsOf(mask, 2 * rim + 2 * toneCell(input))
  // A mask that marks nothing takes nothing out, as with a redraw.
  if (parts.length === 0) return { bitmap }
  const edges: { box: Box; through: Bitmap; gone: Bitmap; outline: boolean }[] = []
  for (const box of parts) {
    const through = await blurred(await grown(await solid(crop(mask, box)), rim + feather), feather)
    // The model makes up all that is let through in any share, and gets it in white alone, as some take no other shade.
    const gone = await solid(through)
    edges.push({ box, through, gone, outline: await outlined(crop(input, box), gone, rim) })
  }
  const holes = async (of: typeof edges) => {
    const hole = await solid({ ...input, data: new Uint8Array(input.data.length) })
    for (const { box, gone } of of) paste(hole, gone, box, { left: 0, top: 0 })
    return hole
  }
  // The model knows no transparency, so how an outline goes on through what it makes up it is asked with that alone.
  const outlines = edges.filter((e) => e.outline)
  const made = await tools.engine(outlines.length ? await spread(input) : input, await holes(edges))
  const back = await resized(tools.codec, made.bitmap, input)
  const shape = outlines.length ? await tools.engine(await shapeOf(input), await holes(outlines)) : undefined
  const shapes = shape && (await resized(tools.codec, shape.bitmap, input))
  for (const { box, through, gone, outline } of edges) {
    const kept = crop(input, box)
    // The tone is told by what the model kept alone: over the soft edge it made up what is there, and the picture may
    // still show the thing's shadow. Models answer without transparency, so what they made up takes on that round it too.
    const toned = await matchTone(kept, crop(back, box), gone, outline ? [0, 1, 2] : [0, 1, 2, 3])
    const drawn = outline && shapes ? await shaped(toned, crop(shapes, box)) : toned
    paste(bitmap, await blend(kept, drawn, through), box, { left: 0, top: 0 })
  }
  const [cost] = sumCosts([made, shape].flatMap((call) => call?.cost ?? []))
  return { ...made, bitmap, ...(cost ? { cost } : {}), ...noted([made.note, shape?.note]) }
}
