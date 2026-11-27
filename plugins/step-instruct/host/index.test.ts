import type { Bitmap, EditStepRunner, PluginContext, RedrawRequest, StepCall, StepRunContext } from '@picreation/plugin-api'
import { describe, expect, it } from 'vitest'
import { activate } from './index.ts'

function runner(): EditStepRunner {
  let registered: EditStepRunner | undefined
  activate({ editSteps: { register: (_: string, r: EditStepRunner) => (registered = r) } } as unknown as PluginContext)
  if (!registered) throw new Error('no runner registered')
  return registered
}

const MASK = '/project/assets/mask.png'
const settings = { instruction: '把天空换成黄昏', mask: null as string | null, model: '', seed: 7, count: 1 }
const call = (more: Partial<typeof settings>, mask?: string): StepCall => ({
  settings: { ...settings, ...more },
  input: { path: '/project/assets/in.png', kind: 'image', width: 640, height: 480 },
  description: '灯塔',
  assets: mask ? { mask } : {},
})

describe('the instruct step', () => {
  it.each([
    ['the whole picture on the app’s choice of model', call({ count: 3 }), { task: 'instruct-edit', width: 640, height: 480, count: 3 }],
    [
      'a painted region on a chosen model',
      call({ model: 'gemini-3-pro-image', mask: 'm.png' }, MASK),
      { task: 'instruct-edit', width: 640, height: 480, count: 1, masked: true, mask: MASK, model: 'gemini-3-pro-image' },
    ],
  ])('plan asks one instruct-edit call per variant: %s', async (_, c, engineCall) => {
    expect(await runner().plan(c)).toEqual({ output: { width: 640, height: 480 }, calls: [engineCall] })
  })

  it('a run has the app redraw in instruct mode, through the mask brought to the picture’s size', async () => {
    const written: Record<string, Bitmap> = {}
    const redraws: RedrawRequest[] = []
    const ctx = {
      dir: '/run',
      image: {
        read: async () => ({ width: 320, height: 240, data: new Uint8Array(320 * 240 * 4) }),
        write: async (b: Bitmap, path: string) => void (written[path] = b),
        resize: async (_: Bitmap, width: number, height: number) => ({ width, height, data: new Uint8Array(width * height * 4) }),
      },
      redraw: async (r: RedrawRequest) => {
        redraws.push(r)
        return [{ file: '/run/drawn.png', width: 640, height: 480, seed: 7 }]
      },
    } as unknown as StepRunContext
    const made = await runner().run(call({ model: 'm', count: 2, mask: 'm.png' }, MASK), ctx)
    expect(redraws).toEqual([
      {
        mode: 'instruct',
        input: '/project/assets/in.png',
        mask: '/run/mask.png',
        prompt: '把天空换成黄昏',
        strength: 1,
        seed: 7,
        count: 2,
        model: 'm',
      },
    ])
    expect(written['/run/mask.png']).toMatchObject({ width: 640, height: 480 })
    expect(made.outputs).toEqual([{ path: '/run/drawn.png', kind: 'image', width: 640, height: 480, seed: 7 }])
  })
})
