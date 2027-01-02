/**
 * The built-in edit steps: redraw a painted area (inpaint), take marked things out (erase), extend the picture
 * (outpaint), upscale, recolour, crop and tone. The first four use the app's redraw, which handles the model's limits, tiles
 * and the blend through the mask; the others are pixel work alone, as `adjust` is, which did both before they were two.
 * The kernel has already checked the settings against the manifest's fields, and the required ones are set, when a plan
 * or a run gets them.
 */
import { join } from 'node:path'
import type { Bitmap, Drawn, EditStepRunner, PluginContext, StepCall, StepMade, StepPlan, StepRunContext } from '@picreation/plugin-api'
import {
  adjust,
  adjusted,
  extend,
  extended,
  feather,
  gray,
  recolorInPlace,
  seam,
  seamBox,
  upscaled,
  type Adjust,
  type Pad,
} from './pixels.ts'

interface Inpaint {
  mask: string
  prompt: string
  strength: number
  feather: number
  seed: number | null
  count: number
  model: string
}
interface Erase {
  mask: string
  /** '' leaves the choice of model to the app. */
  model: string
}
interface Recolor {
  mask: string
  color: string
}
interface Outpaint {
  pad: Pad
  prompt: string
  seed: number | null
  count: number
  model: string
}
interface Upscale {
  factor: number
  strength: number
  seed: number | null
}

const settingsOf = <T>(call: StepCall) => call.settings as unknown as T

/**
 * What an upscale that adds detail asks for when the picture has no description of its own (an imported one): only
 * sharper detail, nothing new.
 */
const DETAIL = 'high quality, sharp focus, fine detail'

/** Why a redraw has nothing to draw from: neither the step nor the picture (an imported one) says what. */
function undescribed(call: StepCall, prompt: string): Pick<StepPlan, 'blocker'> {
  return !call.description.trim() && !prompt.trim() ? { blocker: '原图没有提示词，需要在这一步填写' } : {}
}

/** The model a redraw is asked of; none leaves the choice to the app. */
const asked = (model: string) => (model ? { model } : {})

/** The pictures a redraw drew, as the step's outputs. */
const drawn = (pictures: Drawn[]): StepMade => ({
  outputs: pictures.map((d) => ({
    path: d.file,
    kind: 'image',
    width: d.width,
    height: d.height,
    ...(d.seed === undefined ? {} : { seed: d.seed }),
    ...(d.cost ? { cost: d.cost } : {}),
  })),
})

/** Writes `bitmap` into the run's folder as `name` and returns it as the step's one output. */
async function written(ctx: StepRunContext, bitmap: Bitmap, name: string): Promise<StepMade> {
  const path = join(ctx.dir, name)
  await ctx.image.write(bitmap, path)
  return { outputs: [{ path, kind: 'image', width: bitmap.width, height: bitmap.height }] }
}

/**
 * An earlier step may have resized the picture since the mask was painted. For pixel work use the decoded size, which
 * may differ from the one reported upstream. Only resampling and redraws need opaque gray rather than just red.
 */
async function readMask(call: StepCall, ctx: StepRunContext, pixels?: Bitmap): Promise<Bitmap> {
  const { width, height } = pixels ?? call.input
  const mask = await ctx.image.read(call.assets['mask'] ?? '')
  if (mask.width !== width || mask.height !== height) return ctx.image.resize(gray(mask), width, height)
  return pixels ? mask : gray(mask)
}

async function maskFile(call: StepCall, ctx: StepRunContext): Promise<string> {
  const file = join(ctx.dir, 'mask.png')
  await ctx.image.write(await readMask(call, ctx), file)
  return file
}

const inpaint: EditStepRunner = {
  plan(call) {
    const s = settingsOf<Inpaint>(call)
    const { width, height } = call.input
    const mask = call.assets['mask']
    return {
      ...undescribed(call, s.prompt),
      output: { width, height },
      calls: [{ task: 'inpaint', width, height, masked: true, ...(mask ? { mask } : {}), count: s.count, ...asked(s.model) }],
    }
  },
  async run(call, ctx) {
    const { strength, feather, seed, count, ...s } = settingsOf<Inpaint>(call)
    const mask = await maskFile(call, ctx)
    const prompt = s.prompt || call.description
    return drawn(await ctx.redraw({ input: call.input.path, mask, prompt, strength, feather, seed, count, ...asked(s.model) }))
  },
  // Version 1 left the model to the app. Before version 3 the edge was as hard as the paint, and steps keep what they made.
  migrate: (settings) => ({ model: '', ...settings, feather: 0 }),
}

const erase: EditStepRunner = {
  plan(call) {
    const { model } = settingsOf<Erase>(call)
    const { width, height } = call.input
    return { output: { width, height }, calls: [{ task: 'erase', width, height, ...asked(model) }] }
  },
  async run(call, ctx) {
    const { model } = settingsOf<Erase>(call)
    const ask = { input: call.input.path, mask: await maskFile(call, ctx), prompt: '', strength: 1, seed: null, mode: 'erase' as const }
    return drawn(await ctx.redraw({ ...ask, ...asked(model) }))
  },
}

const recolor: EditStepRunner = {
  plan: ({ input: { width, height } }) => ({ output: { width, height }, calls: [] }),
  async run(call, ctx) {
    const input = await ctx.image.read(call.input.path)
    const mask = await readMask(call, ctx, input)
    recolorInPlace(input, mask, settingsOf<Recolor>(call).color)
    return written(ctx, input, 'recolored.png')
  },
}

const outpaint: EditStepRunner = {
  plan(call) {
    const s = settingsOf<Outpaint>(call)
    const output = extended(s.pad, call.input)
    // The seam mask is written only when the step runs; its box is what that redraw draws, and so what it costs.
    const region = seamBox(call.input, s.pad, output, feather(call.input))
    const calls = region ? [{ task: 'inpaint', ...output, masked: true, extend: true, region, count: s.count, ...asked(s.model) }] : []
    return { ...undescribed(call, s.prompt), output, calls }
  },
  async run(call, ctx) {
    const s = settingsOf<Outpaint>(call)
    const size = extended(s.pad, call.input)
    const [init, mask] = [join(ctx.dir, 'init.png'), join(ctx.dir, 'mask.png')]
    await ctx.image.write(extend(await ctx.image.read(call.input.path), s.pad, size), init)
    await ctx.image.write(seam(call.input, s.pad, size, feather(call.input)), mask)
    const { seed, count } = s
    const prompt = s.prompt || call.description
    // The new area is drawn anew, so all the way.
    return drawn(await ctx.redraw({ input: init, mask, prompt, strength: 1, seed, count, mode: 'extend', ...asked(s.model) }))
  },
  // Version 1 made one picture and left the model to the app.
  migrate: (settings) => ({ ...settings, count: 1, model: '' }),
}

const upscale: EditStepRunner = {
  plan(call) {
    const s = settingsOf<Upscale>(call)
    const output = upscaled(s.factor, call.input)
    // An upscale that adds no detail only resizes.
    return { output, calls: s.strength > 0 ? [{ task: 'image-to-image', ...output }] : [] }
  },
  async run(call, ctx) {
    const s = settingsOf<Upscale>(call)
    const { width, height } = upscaled(s.factor, call.input)
    const resized = await ctx.image.resize(await ctx.image.read(call.input.path), width, height)
    const made = await written(ctx, resized, 'upscaled.png')
    if (s.strength === 0) return made
    const input = made.outputs[0]?.path ?? ''
    return drawn(await ctx.redraw({ input, prompt: call.description || DETAIL, strength: s.strength, seed: s.seed }))
  },
}

/** What a crop, a tone or both at once leave as it is: each step declares only the settings it has. */
const NEUTRAL: Adjust = { crop: null, rotate: 0, flip: false, brightness: 0, contrast: 0, saturation: 0 }
const adjustOf = (call: StepCall): Adjust => ({ ...NEUTRAL, ...call.settings })

const adjustment: EditStepRunner = {
  plan: (call) => ({ output: adjusted(adjustOf(call), call.input), calls: [] }),
  run: async (call, ctx) => written(ctx, adjust(await ctx.image.read(call.input.path), adjustOf(call)), 'adjusted.png'),
}

/** The runner of each step the manifest declares. */
const RUNNERS: Record<string, EditStepRunner> = {
  adjust: adjustment,
  crop: adjustment,
  tone: adjustment,
  inpaint,
  erase,
  recolor,
  outpaint,
  upscale,
}

export function activate(context: PluginContext): void {
  for (const [id, runner] of Object.entries(RUNNERS)) context.editSteps.register(id, runner)
}
