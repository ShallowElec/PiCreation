/**
 * The edits a picture goes through after it is made, in order, left to right on its timeline: redraw a painted area,
 * extend the canvas, upscale, crop and adjust. They belong to the picture and change nothing in place: each step reads
 * the output of the step before it (the first reads the picture's current result) and writes an output of its own, so
 * a step can be changed, turned off, moved or removed, and only the steps after it run again. The canvas, and every
 * line leaving the picture, see the last output.
 */
import { z } from 'zod'

export const STEP_KINDS = ['inpaint', 'outpaint', 'upscale', 'adjust'] as const
export type StepKind = (typeof STEP_KINDS)[number]

export const stepName: Record<StepKind, string> = { inpaint: '局部重绘', outpaint: '扩图', upscale: '放大', adjust: '裁剪和调色' }

const asset = z.string().regex(/^[0-9a-f]{64}\.(png|jpg|webp)$/)
const seed = z
  .int()
  .min(0)
  .max(2 ** 32 - 1)
  .nullable()
const unit = z.number().min(0).max(1)
const signed = z.number().min(-1).max(1)
export const costSchema = z.object({ amount: z.number().min(0), currency: z.string().min(1) })

/** What each kind of step does, apart from its id and whether it is on. */
const editSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('inpaint'),
    /** A grayscale picture the size of the step's input: white is redrawn, black kept. Scaled when the input's size changes. */
    mask: asset.nullable(),
    /** What to draw in the painted area; '' keeps to the picture's own description. */
    prompt: z.string(),
    /** How far the redrawn area may move from what is there, 0–1. */
    strength: unit,
    seed,
  }),
  z.object({
    kind: z.literal('outpaint'),
    /** Pixels added on each side of the input, which are then drawn to fit the picture. */
    pad: z.object({ left: z.int().min(0), top: z.int().min(0), right: z.int().min(0), bottom: z.int().min(0) }),
    prompt: z.string(),
    seed,
  }),
  z.object({
    kind: z.literal('upscale'),
    /** The output's size over the input's. */
    factor: z.number().min(1).max(4),
    /** Detail added while upscaling, 0–1; 0 only resizes. */
    strength: unit,
    seed,
  }),
  z.object({
    kind: z.literal('adjust'),
    /** The part kept, as shares of the input's width and height; null keeps all of it. Applied before turning. */
    crop: z.object({ x: unit, y: unit, w: unit, h: unit }).nullable(),
    /** Clockwise, in degrees. */
    rotate: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]),
    flip: z.boolean(),
    /** -1–1 each; 0 leaves the picture as it is. */
    brightness: signed,
    contrast: signed,
    saturation: signed,
  }),
])
export type Edit = z.infer<typeof editSchema>

export const stepSchema = z.intersection(z.object({ id: z.string().min(1), on: z.boolean() }), editSchema)
export type Step = z.infer<typeof stepSchema>

/** A step's output, with what it was made from, so a change to either shows it out of date, and what that cost. */
export const outputSchema = z.object({
  asset,
  width: z.int().positive(),
  height: z.int().positive(),
  made: z.object({ input: asset, edit: editSchema, seed: z.int().optional(), cost: costSchema.optional() }),
})
export type Output = z.infer<typeof outputSchema>

/** A new step of `kind` with the settings it starts with. */
export function newEdit(kind: StepKind): Edit {
  switch (kind) {
    case 'inpaint':
      return { kind, mask: null, prompt: '', strength: 1, seed: null }
    case 'outpaint':
      return { kind, pad: { left: 0, top: 0, right: 0, bottom: 0 }, prompt: '', seed: null }
    case 'upscale':
      return { kind, factor: 2, strength: 0.3, seed: null }
    case 'adjust':
      return { kind, crop: null, rotate: 0, flip: false, brightness: 0, contrast: 0, saturation: 0 }
  }
}

/** A step without its id and on/off: what its output depends on. */
export const editOf = (step: Step): Edit => {
  const { id: _id, on: _on, ...edit } = step
  return edit as Edit
}

export interface Size {
  width: number
  height: number
}

/** The largest picture the engine draws: 4096 on a side and 4.2 MP in all. */
const MAX_SIDE = 4096
const MAX_PIXELS = 4.2e6

/** The engine draws at sizes that are multiples of 16. */
const up16 = (n: number) => Math.max(16, Math.ceil(n / 16) * 16)

/**
 * The size of the picture a step has the engine draw, from its input's size, or null for a step that needs no engine.
 * The engine draws on a grid of 16: a picture off it is padded out to the next line of the grid and the padding cut off
 * again, so nothing is resampled. Extending keeps that padding on the right and bottom, so the user gets at least the
 * border they dragged. An upscale that adds no detail is a resize only, which no engine limit applies to.
 */
export function engineSize(step: Edit, input: Size): Size | null {
  switch (step.kind) {
    case 'inpaint':
      return { width: up16(input.width), height: up16(input.height) }
    case 'outpaint':
      return { width: up16(input.width + step.pad.left + step.pad.right), height: up16(input.height + step.pad.top + step.pad.bottom) }
    case 'upscale': {
      if (step.strength === 0) return null
      const big = upscaled(step.factor, input)
      return { width: up16(big.width), height: up16(big.height) }
    }
    case 'adjust':
      return null
  }
}

/** The size an upscale by `factor` makes, exactly, before any padding for the engine. */
export const upscaled = (factor: number, input: Size): Size => ({
  width: Math.max(1, Math.round(input.width * factor)),
  height: Math.max(1, Math.round(input.height * factor)),
})

type Crop = NonNullable<Extract<Edit, { kind: 'adjust' }>['crop']>

/** The pixels a crop keeps of a picture of `input`'s size: at least one, and never past its edges. */
export function cropBox(c: Crop, input: Size): Size & { x: number; y: number } {
  const x = Math.min(input.width - 1, Math.round(c.x * input.width))
  const y = Math.min(input.height - 1, Math.round(c.y * input.height))
  const width = Math.max(1, Math.min(input.width - x, Math.round(c.w * input.width)))
  const height = Math.max(1, Math.min(input.height - y, Math.round(c.h * input.height)))
  return { x, y, width, height }
}

/** The size of a step's output from its input's size, as running it makes. */
export function outputSize(step: Edit, input: Size): Size {
  switch (step.kind) {
    case 'inpaint':
      return input
    // Extending keeps the padding to the engine's grid; see engineSize.
    case 'outpaint':
      return engineSize(step, input) ?? input
    case 'upscale':
      return upscaled(step.factor, input)
    case 'adjust': {
      const { width, height } = step.crop ? cropBox(step.crop, input) : input
      return step.rotate === 90 || step.rotate === 270 ? { width: height, height: width } : { width, height }
    }
  }
}

/**
 * Why a step cannot run as it is, in words for the user, or null when it can. With the size of the picture it reads,
 * it also says when the picture it would draw is larger than the engine can; with the picture's own description
 * (empty for an imported picture), that a redraw has nothing to draw from.
 */
export function stepBlocker(step: Step, input?: Size, description?: string): string | null {
  if (step.kind === 'inpaint' && !step.mask) return '尚未涂抹需要重绘的区域'
  if (step.kind === 'outpaint' && step.pad.left + step.pad.top + step.pad.right + step.pad.bottom === 0) return '尚未设置扩展范围'
  if (step.kind === 'upscale' && step.factor <= 1) return '放大倍数须大于 1'
  if ((step.kind === 'inpaint' || step.kind === 'outpaint') && description !== undefined && !description.trim() && !step.prompt.trim()) {
    return step.kind === 'inpaint' ? '原图没有描述，请填写「重绘内容」' : '原图没有描述，请填写「扩展内容」'
  }
  const size = input && engineSize(step, input)
  if (size && (size.width > MAX_SIDE || size.height > MAX_SIDE || size.width * size.height > MAX_PIXELS)) {
    return `目标尺寸 ${size.width}×${size.height} 超出引擎上限（单边 ${MAX_SIDE}，总计 ${MAX_PIXELS / 1e6} MP）`
  }
  return null
}

export interface Link {
  step: Step
  /** The picture it reads: the result before it, or null when that does not exist yet. */
  input: string | null
  output: Output | undefined
  /** It has an output made from its input as it is now, with its settings as they are now. */
  fresh: boolean
}

/** Shallow-enough equality for the plain JSON of an edit. */
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/**
 * The picture's steps in order, each with the picture it reads, its output, and whether that output is current.
 * `base` is the picture's current result; a step that is off passes its input on unchanged.
 */
export function chain(base: string | null, steps: Step[], outputs: Record<string, Output>): Link[] {
  let input = base
  return steps.map((step) => {
    const output = outputs[step.id]
    const fresh = !!output && !!input && output.made.input === input && same(output.made.edit, editOf(step))
    const link = { step, input, output, fresh }
    if (step.on) input = fresh && output ? output.asset : null
    return link
  })
}

/** The steps that are on and not current, in order: what running the picture's edits would do. */
export const staleSteps = (links: Link[]): Link[] => links.filter((l) => l.step.on && !l.fresh)

/**
 * What the picture shows, and what lines leaving it carry: the output of the last step that is on, as long as every
 * step on before it is current; otherwise the last current one before the first that is not.
 */
export function shown<T extends { asset: string; width: number; height: number }>(
  base: T | undefined,
  links: Link[],
): T | Output | undefined {
  let last: T | Output | undefined = base
  for (const link of links) {
    if (!link.step.on) continue
    if (!link.fresh || !link.output) break
    last = link.output
  }
  return last
}
