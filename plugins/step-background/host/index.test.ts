import type { Bitmap, EditStepRunner, Made, PluginContext, StepCall, StepRunContext, TaskRequest } from '@picreation/plugin-api'
import { describe, expect, it } from 'vitest'
import { activate } from './index.ts'

/** The one runner the plugin registers. */
function runner(): EditStepRunner {
  let registered: EditStepRunner | undefined
  activate({ editSteps: { register: (_: string, r: EditStepRunner) => (registered = r) } } as unknown as PluginContext)
  if (!registered) throw new Error('nothing registered')
  return registered
}

const INPUT = '/project/assets/in.png'
const ANSWER = '/run/engine/remove-background.png'
const call = (settings: Record<string, unknown>, width = 2, height = 1): StepCall => ({
  settings: { model: '', background: 'transparent', ...settings },
  input: { path: INPUT, kind: 'image', width, height },
  description: '灯塔',
  assets: {},
})

/** A 2×1 bitmap of two RGBA pixels. */
const pixels = (...p: number[][]): Bitmap => ({ width: p.length, height: 1, data: new Uint8Array(p.flat()) })
const PICTURE = pixels([10, 20, 30, 255], [40, 50, 60, 255])

/** `b` scaled to `w`×`h`, each pixel taken from the nearest one. */
function nearest(b: Bitmap, w: number, h: number): Bitmap {
  const data = new Uint8Array(w * h * 4)
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const from = (Math.floor((y * b.height) / h) * b.width + Math.floor((x * b.width) / w)) * 4
      data.set(b.data.subarray(from, from + 4), (y * w + x) * 4)
    }
  return { width: w, height: h, data }
}

/** A run's context over pictures in memory, `input` the step's, whose engine answers `answer` and keeps the requests it gets. */
function context(answer: Bitmap, input = PICTURE) {
  const pictures: Record<string, Bitmap> = { [INPUT]: input, [ANSWER]: answer }
  const requests: TaskRequest[] = []
  const ctx = {
    dir: '/run',
    image: {
      read: async (path: string) => pictures[path] ?? Promise.reject(new Error(`no ${path}`)),
      write: async (b: Bitmap, path: string) => void (pictures[path] = b),
      resize: async (b: Bitmap, w: number, h: number) => nearest(b, w, h),
    },
    engine: async (task: string, r: TaskRequest): Promise<Made> => {
      requests.push(r)
      return { outputs: [{ kind: 'image', file: ANSWER, mime: 'image/png', width: answer.width, height: answer.height }] }
    },
  } as unknown as StepRunContext
  return { ctx, pictures, requests }
}

describe('去背景', () => {
  it.each([
    ['a model chosen', 'birefnet-v2', { model: 'birefnet-v2' }],
    ['the model left to the app', '', {}],
  ])('plan asks for one remove-background call at the picture’s size, with %s', async (_, model, asked) => {
    expect(await runner().plan(call({ model }, 1024, 768))).toEqual({
      output: { width: 1024, height: 768 },
      calls: [{ task: 'remove-background', width: 1024, height: 768, ...asked }],
    })
  })

  it.each([
    ['the chosen model', 'birefnet-v2', { model: 'birefnet-v2' }],
    ['the app’s choice of model', '', {}],
  ])('a run sends the picture, as the app reads it, to %s', async (_, model, asked) => {
    const { ctx, pictures, requests } = context(pixels([255, 255, 255, 255], [0, 0, 0, 255]))
    await runner().run(call({ model }), ctx)
    expect(requests).toEqual([{ media: ['/run/picture.png'], ...asked }])
    expect(pictures['/run/picture.png']).toEqual(PICTURE)
  })

  it.each([
    ['a gray matte', pixels([255, 255, 255, 255], [128, 128, 128, 255]), pixels([10, 20, 30, 255], [40, 50, 60, 128])],
    ['a cut-out', pixels([11, 21, 31, 200], [0, 0, 0, 0]), pixels([11, 21, 31, 200], [0, 0, 0, 0])],
    // Opaque but in colour: the subject fills the picture, and none of it may turn see-through.
    ['a cut-out that keeps all of the picture', PICTURE, PICTURE],
    // Answered at the model's own size: the 1×1 white matte has to cover both pixels, not just the first.
    ['a matte of another size', pixels([255, 255, 255, 255]), PICTURE],
  ])('%s from the backend becomes the picture’s alpha', async (_, answer, cut) => {
    const { ctx, pictures } = context(answer)
    const made = await runner().run(call({}), ctx)
    expect(made.outputs).toEqual([{ path: '/run/cut-out.png', kind: 'image', width: 2, height: 1 }])
    expect(pictures['/run/cut-out.png']).toEqual(cut)
  })

  it.each([
    // The engine saw the see-through red on white, and says its colour is the mix.
    ['a cut-out', pixels([242, 147, 147, 255], [0, 0, 0, 0]), pixels([230, 40, 40, 128], [40, 50, 60, 0])],
    ['a matte', pixels([255, 255, 255, 255], [0, 0, 0, 255]), pixels([230, 40, 40, 128], [40, 50, 60, 0])],
  ])('keeps the colour and the transparency the picture had, from %s', async (_, answer, cut) => {
    const { ctx, pictures } = context(answer, pixels([230, 40, 40, 128], [40, 50, 60, 64]))
    await runner().run(call({}), ctx)
    expect(pictures['/run/cut-out.png']).toEqual(cut)
  })

  it.each([
    ['a cut-out of nothing', pixels([0, 0, 0, 0], [0, 0, 0, 0])],
    ['a matte with no more than a haze', pixels([20, 20, 20, 255], [3, 3, 3, 255])],
  ])('says that there is no subject and makes no picture, of %s', async (_, answer) => {
    const { ctx, pictures } = context(answer)
    await expect(runner().run(call({ background: 'white' }), ctx)).rejects.toThrow('没有找到主体')
    expect(pictures).not.toHaveProperty('/run/cut-out.png')
  })

  it.each([
    ['white', pixels([10, 20, 30, 255], [255, 255, 255, 255])],
    ['black', pixels([10, 20, 30, 255], [0, 0, 0, 255])],
  ])('a %s background fills where the matte is empty, opaque', async (background, filled) => {
    const { ctx, pictures } = context(pixels([255, 255, 255, 255], [0, 0, 0, 255]))
    await runner().run(call({ background }), ctx)
    expect(pictures['/run/cut-out.png']).toEqual(filled)
  })
})
