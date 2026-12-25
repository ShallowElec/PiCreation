/**
 * 抠图: cuts the picture's subject out through the engine task `remove-background`, onto transparency or onto plain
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

/**
 * `cut`, what a backend cut out of `picture`, with the alpha the picture had under its own. A model knows no
 * transparency and got the picture on some ground, so where it lets that through its own colour is kept, not the mix.
 */
function within(picture: Bitmap, cut: Bitmap): Bitmap {
  const data = new Uint8Array(cut.data)
  for (let i = 0; i < data.length; i += 4) {
    const alpha = picture.data[i + 3] ?? 0
    if (alpha === 255) continue
    data.set(picture.data.subarray(i, i + 3), i)
    data[i + 3] = Math.round(((data[i + 3] ?? 0) * alpha) / 255)
  }
  return { ...cut, data }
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

/** Whether `cut` has no subject: no more than one in 2000 pixels of `picture` keeps over half of its alpha. */
function isEmpty(picture: Bitmap, cut: Bitmap): boolean {
  let [shows, left] = [0, 0]
  for (let i = 3; i < cut.data.length; i += 4) {
    const alpha = picture.data[i] ?? 0
    if (alpha > 0) shows++
    if (2 * (cut.data[i] ?? 0) > alpha) left++
  }
  return 2000 * left <= shows
}

const removeBackground: EditStepRunner = {
  plan(call) {
    const { width, height } = call.input
    return { output: { width, height }, calls: [{ task: 'remove-background', width, height, ...modelOf(settingsOf(call)) }] }
  },
  async run(call, ctx) {
    const s = settingsOf(call)
    const { width, height } = call.input
    // The engine gets the picture as the app reads it: another reader takes the colours of a photo in Display P3, of a
    // CMYK file or of 16 bits otherwise, and what it cuts out would not be what the person sees.
    const picture = await ctx.image.read(call.input.path)
    const seen = join(ctx.dir, 'picture.png')
    await ctx.image.write(picture, seen)
    const made = await ctx.engine('remove-background', { media: [seen], ...modelOf(s) })
    const file = made.outputs.find((o) => o.kind === 'image')?.file
    if (!file) throw new Error('引擎没有返回抠图结果')
    // Some models answer at their own working size.
    let answer = await ctx.image.read(file)
    if (answer.width !== width || answer.height !== height) answer = await ctx.image.resize(answer, width, height)
    const cut = isMatte(answer) ? matted(picture, answer) : within(picture, answer)
    if (isEmpty(picture, cut)) throw new Error('没有找到主体')
    const path = join(ctx.dir, 'cut-out.png')
    await ctx.image.write(s.background === 'transparent' ? cut : onto(cut, FILL[s.background]), path)
    return { outputs: [{ path, kind: 'image', width, height, ...(made.cost ? { cost: made.cost } : {}) }] }
  },
}

export function activate(context: PluginContext): void {
  context.editSteps.register('remove-background', removeBackground)
}
