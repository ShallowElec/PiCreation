/**
 * The edit step 指令编辑: a model that edits from an instruction changes the picture as the user's words say. The
 * app's redraw in instruct mode gives the model the region as its reference picture, at a size the model draws, and
 * puts back what of the answer was asked for: with most models only what is inside the mask, and the rest stays exactly as
 * it was; a model that is shown selections may also change what is round it. With no mask, the whole picture is the model's.
 */
import { join } from 'node:path'
import type { Bitmap, EditStepRunner, PluginContext, StepCall } from '@picreation/plugin-api'

interface Instruct {
  instruction: string
  model: string
  seed: number | null
  count: number
}

const settingsOf = (call: StepCall) => call.settings as unknown as Instruct

/** A mask read from any picture: its red channel (white strokes on transparent read as white), opaque gray. */
function gray(b: Bitmap): Bitmap {
  const data = new Uint8Array(b.data.length)
  for (let i = 0; i < data.length; i += 4) {
    data.fill(b.data[i] ?? 0, i, i + 3)
    data[i + 3] = 255
  }
  return { ...b, data }
}

const instruct: EditStepRunner = {
  plan(call) {
    const s = settingsOf(call)
    const { width, height } = call.input
    const mask = call.assets['mask']
    return {
      output: { width, height },
      // The app draws each variant in a call of its own, at the size the model draws the region at.
      calls: [
        {
          task: 'instruct-edit',
          width,
          height,
          count: s.count,
          ...(mask ? { masked: true, mask } : {}),
          ...(s.model ? { model: s.model } : {}),
        },
      ],
    }
  },
  async run(call, ctx) {
    const s = settingsOf(call)
    const { width, height } = call.input
    let mask: string | undefined
    const painted = call.assets['mask']
    if (painted) {
      // The mask was painted on the picture as it was then; a step before it may since have changed its size.
      let b = gray(await ctx.image.read(painted))
      if (b.width !== width || b.height !== height) b = await ctx.image.resize(b, width, height)
      mask = join(ctx.dir, 'mask.png')
      await ctx.image.write(b, mask)
    }
    const drawn = await ctx.redraw({
      mode: 'instruct',
      input: call.input.path,
      ...(mask ? { mask } : {}),
      prompt: s.instruction,
      // An instruction edit takes the picture as a reference, not as a start to move away from.
      strength: 1,
      seed: s.seed,
      count: s.count,
      ...(s.model ? { model: s.model } : {}),
    })
    return {
      outputs: drawn.map((d) => ({
        path: d.file,
        kind: 'image' as const,
        width: d.width,
        height: d.height,
        ...(d.seed === undefined ? {} : { seed: d.seed }),
        ...(d.cost ? { cost: d.cost } : {}),
      })),
    }
  },
}

export function activate(context: PluginContext): void {
  context.editSteps.register('instruct', instruct)
}
