import { join } from 'node:path'
import type { EditStepRunner, StepCall } from '@picreation/plugin-api'

function target({ input, settings }: StepCall) {
  const { factor, model } = settings as { factor: number; model: string }
  const width = Math.round(input.width * factor)
  const height = Math.round(input.height * factor)
  return { width, height, ...(model ? { model } : {}) }
}

export const superResolution: EditStepRunner = {
  plan(call) {
    const request = target(call)
    const { width, height } = request
    return { output: { width, height }, calls: [{ task: 'upscale', ...request }] }
  },
  async run(call, ctx) {
    // The portable readers do not all understand the original photo's format, colour space or orientation.
    const source = join(ctx.dir, 'picture.png')
    await ctx.image.write(await ctx.image.read(call.input.path), source)
    const request = target(call)
    const made = await ctx.engine('upscale', { ...request, media: [source], params: { factor: call.settings['factor'] as number } })
    const result = made.outputs.find((o) => o.kind === 'image')
    if (!result) throw new Error('引擎没有返回放大后的图片')
    const { width, height } = request
    if (result.width !== width || result.height !== height) throw new Error('放大后的图片尺寸与所选倍数不符')
    return { outputs: [{ path: result.file, kind: 'image', width, height, ...(made.cost ? { cost: made.cost } : {}) }] }
  },
}
