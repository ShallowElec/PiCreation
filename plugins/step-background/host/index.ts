/**
 * 去背景: cuts the picture's subject out through the engine task `remove-background`, onto transparency or onto plain
 * white or black. Backends answer that task in one of two ways, and both are taken: a cut-out (the subject with an alpha
 * of its own) or a matte (a gray picture, white where the subject is), which is then laid onto the picture as its alpha.
 */
import { join } from 'node:path'
import type { Bitmap, EditStepRunner, PluginContext, StepCall } from '@picreation/plugin-api'

type Background = 'transparent' | 'white' | 'black'

interface Settings {
  /** '' leaves the choice of model to the app. */
  model: string
  background: Background
}

const settingsOf = (call: StepCall) => call.settings as unknown as Settings
const modelOf = (s: Settings) => (s.model ? { model: s.model } : {})

/** What each plain background fills with. */
const FILL: Record<Exclude<Background, 'transparent'>, number> = { white: 255, black: 0 }

/**
 * Whether the backend's answer is a matte rather than a cut-out: opaque and gray all over. Opaque alone would not tell,
 * since a cut-out whose subject fills the whole picture is opaque too, and taking its colours as a matte would make its
 * dark parts see-through.
 */
function isMatte(b: Bitmap): boolean {
  const d = b.data
  for (let i = 0; i < d.length; i += 4) if (d[i + 3] !== 255 || d[i] !== d[i + 1] || d[i] !== d[i + 2]) return false
  return true
}

/** `picture` with `matte` as its alpha, on top of the alpha it had. */
function matted(picture: Bitmap, matte: Bitmap): Bitmap {
  const data = new Uint8Array(picture.data)
  for (let i = 0; i < data.length; i += 4) data[i + 3] = Math.round(((data[i + 3] ?? 0) * (matte.data[i] ?? 0)) / 255)
  return { ...picture, data }
}

/** `picture` laid onto a plain `fill`, opaque. */
function onto(picture: Bitmap, fill: number): Bitmap {
  const data = new Uint8Array(picture.data)
  for (let i = 0; i < data.length; i += 4) {
    const a = (data[i + 3] ?? 0) / 255
    for (let c = i; c < i + 3; c++) data[c] = Math.round((data[c] ?? 0) * a + fill * (1 - a))
    data[i + 3] = 255
  }
  return { ...picture, data }
}

const removeBackground: EditStepRunner = {
  plan(call) {
    const { width, height } = call.input
    return { output: { width, height }, calls: [{ task: 'remove-background', width, height, ...modelOf(settingsOf(call)) }] }
  },
  async run(call, ctx) {
    const s = settingsOf(call)
    const { width, height } = call.input
    const made = await ctx.engine('remove-background', { media: [call.input.path], ...modelOf(s) })
    const file = made.outputs.find((o) => o.kind === 'image')?.file
    if (!file) throw new Error('后端没有返回抠好的图片')
    // Some models answer at their own working size.
    let answer = await ctx.image.read(file)
    if (answer.width !== width || answer.height !== height) answer = await ctx.image.resize(answer, width, height)
    const cut = isMatte(answer) ? matted(await ctx.image.read(call.input.path), answer) : answer
    const path = join(ctx.dir, 'cut-out.png')
    await ctx.image.write(s.background === 'transparent' ? cut : onto(cut, FILL[s.background]), path)
    return { outputs: [{ path, kind: 'image', width, height, ...(made.cost ? { cost: made.cost } : {}) }] }
  },
}

export function activate(context: PluginContext): void {
  context.editSteps.register('remove-background', removeBackground)
}
