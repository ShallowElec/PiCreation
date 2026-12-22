import type { Bitmap, EditStepRunner, PluginContext, RedrawRequest, StepCall, StepRunContext } from '@picreation/plugin-api'
import { describe, expect, it } from 'vitest'
import { activate } from './index.ts'

/** The runners the plugin registers, by step id. */
function runners(): Record<string, EditStepRunner> {
  const registered: Record<string, EditStepRunner> = {}
  activate({ editSteps: { register: (id: string, runner: EditStepRunner) => (registered[id] = runner) } } as unknown as PluginContext)
  return registered
}

const MASK = '/project/assets/mask.png'
const call = (settings: Record<string, unknown>, width: number, height: number, description = '灯塔'): StepCall => ({
  settings,
  input: { path: '/project/assets/in.png', kind: 'image', width, height },
  description,
  assets: 'mask' in settings ? { mask: MASK } : {},
})

const adjust = { crop: null, rotate: 0, flip: false, brightness: 0, contrast: 0, saturation: 0 }
const inpaint = { mask: 'm.png', prompt: '', strength: 1, seed: null, count: 1 }
const erase = { mask: 'm.png', model: '' }
const outpaint = { pad: { left: 0, top: 0, right: 0, bottom: 0 }, prompt: '', seed: null }
const upscale = { factor: 2, strength: 0.3, seed: null }

describe('the basic steps', () => {
  it.each([
    [
      'a crop to the left half turned a quarter',
      'adjust',
      call({ ...adjust, crop: { x: 0, y: 0, w: 0.5, h: 1 }, rotate: 90 }, 100, 70),
      { output: { width: 70, height: 50 }, calls: [] },
    ],
    [
      'a redraw of a painted area',
      'inpaint',
      call({ ...inpaint, count: 3 }, 70, 50),
      { output: { width: 70, height: 50 }, calls: [{ task: 'inpaint', width: 70, height: 50, masked: true, mask: MASK, count: 3 }] },
    ],
    [
      'a redraw of a picture without a description',
      'inpaint',
      call(inpaint, 512, 512, ''),
      { blocker: '原图没有提示词：填写「重绘内容」', output: { width: 512, height: 512 } },
    ],
    [
      'an erase, which needs no words',
      'erase',
      call({ ...erase, model: 'lama' }, 70, 50, ''),
      { output: { width: 70, height: 50 }, calls: [{ task: 'erase', width: 70, height: 50, model: 'lama' }] },
    ],
    [
      'an extension, exactly as large as its pads make it',
      'outpaint',
      call({ ...outpaint, pad: { left: 0, top: 0, right: 10, bottom: 0 } }, 70, 50),
      { output: { width: 80, height: 50 }, calls: [{ task: 'inpaint', width: 80, height: 50, masked: true }] },
    ],
    [
      'an extension of a picture without a description',
      'outpaint',
      call({ ...outpaint, pad: { left: 64, top: 0, right: 0, bottom: 0 } }, 512, 512, ''),
      { blocker: '原图没有提示词：填写「扩展内容」', output: { width: 576, height: 512 } },
    ],
    [
      'an upscale that adds detail',
      'upscale',
      call(upscale, 80, 64),
      { output: { width: 160, height: 128 }, calls: [{ task: 'image-to-image', width: 160, height: 128 }] },
    ],
    [
      'an upscale that only resizes',
      'upscale',
      call({ ...upscale, factor: 1.5, strength: 0 }, 1024, 1056),
      { output: { width: 1536, height: 1584 }, calls: [] },
    ],
  ])('plan gives the output size, blocker and engine calls of %s', async (_, step, c, plan) => {
    expect(await runners()[step]?.plan(c)).toMatchObject(plan)
  })

  /** A run's context over pictures in memory, keeping what it writes and the redraws it asks for. */
  function context(pictures: Record<string, Bitmap>) {
    const redraws: RedrawRequest[] = []
    const ctx = {
      dir: '/run',
      image: {
        read: async (path: string) => pictures[path] ?? Promise.reject(new Error(`no ${path}`)),
        write: async (b: Bitmap, path: string) => void (pictures[path] = b),
        resize: async (b: Bitmap, width: number, height: number) => ({ width, height, data: new Uint8Array(width * height * 4) }),
      },
      redraw: async (r: RedrawRequest) => {
        redraws.push(r)
        return [{ file: '/run/drawn.png', width: 1, height: 1, seed: 5 }]
      },
    } as unknown as StepRunContext
    return { ctx, redraws, pictures }
  }
  const gray = (width: number, height: number): Bitmap => ({ width, height, data: new Uint8Array(width * height * 4).fill(128) })

  it('an extension redraws the picture extended by its pads, all the way, through the mask of its new border', async () => {
    const { ctx, redraws, pictures } = context({ '/project/assets/in.png': gray(70, 50) })
    const made = await runners()['outpaint']?.run(call({ ...outpaint, pad: { left: 0, top: 0, right: 10, bottom: 0 } }, 70, 50), ctx)
    expect(redraws).toEqual([{ input: '/run/init.png', mask: '/run/mask.png', prompt: '灯塔', strength: 1, seed: null }])
    expect([pictures['/run/init.png'], pictures['/run/mask.png']].map((b) => b && `${b.width}×${b.height}`)).toEqual(['80×50', '80×50'])
    expect(made?.outputs).toEqual([{ path: '/run/drawn.png', kind: 'image', width: 1, height: 1, seed: 5 }])
  })

  it.each([
    ['a redraw', 'inpaint', inpaint, undefined],
    ['an erase', 'erase', erase, 'erase'],
  ])(
    '%s stretches its mask, painted on the picture as it was, to the picture an earlier step has since resized',
    async (_, id, s, mode) => {
      const { ctx, redraws, pictures } = context({ '/project/assets/in.png': gray(160, 120), [MASK]: gray(80, 60) })
      await runners()[id]?.run(call(s, 160, 120), ctx)
      expect(redraws.map((r) => [r.input, r.mask, r.mode])).toEqual([['/project/assets/in.png', '/run/mask.png', mode]])
      expect(`${pictures['/run/mask.png']?.width}×${pictures['/run/mask.png']?.height}`).toBe('160×120')
    },
  )

  /** The box of a mask's pixels that are not black, as the app's redraw finds the region it draws. */
  function lit(mask: Bitmap) {
    const [xs, ys] = [[] as number[], [] as number[]]
    for (let i = 0; i < mask.width * mask.height; i++) {
      if (!mask.data[i * 4]) continue
      xs.push(i % mask.width)
      ys.push(Math.floor(i / mask.width))
    }
    if (!xs.length) return null
    const [x, y] = [Math.min(...xs), Math.min(...ys)]
    return { x, y, width: Math.max(...xs) - x + 1, height: Math.max(...ys) - y + 1 }
  }

  it.each([
    ['the right', { left: 0, top: 0, right: 10, bottom: 0 }, 70, 50],
    ['the left and the top', { left: 20, top: 8, right: 0, bottom: 0 }, 300, 200],
    ['the top alone', { left: 0, top: 16, right: 0, bottom: 0 }, 320, 240],
    ['all four sides of a picture the fade covers', { left: 16, top: 16, right: 16, bottom: 16 }, 48, 48],
    ['no side, on the grid already', { left: 0, top: 0, right: 0, bottom: 0 }, 64, 48],
  ])('an extension of %s plans the region its run redraws through, so the check prices that', async (_, pad, width, height) => {
    const c = call({ ...outpaint, pad }, width, height)
    const { ctx, pictures } = context({ '/project/assets/in.png': gray(width, height) })
    await runners()['outpaint']?.run(c, ctx)
    const plan = await runners()['outpaint']?.plan(c)
    // No call at all when the mask redraws nothing, as the run's redraw then makes none.
    expect(plan?.calls.map((c) => c.region)).toEqual([lit(pictures['/run/mask.png'] as Bitmap)].filter(Boolean))
  })

  it('an upscale that adds no detail only resizes, without the engine', async () => {
    const { ctx, redraws } = context({ '/project/assets/in.png': gray(8, 6) })
    const made = await runners()['upscale']?.run(call({ ...upscale, strength: 0 }, 8, 6), ctx)
    expect(redraws).toEqual([])
    expect(made?.outputs).toEqual([{ path: '/run/upscaled.png', kind: 'image', width: 16, height: 12 }])
  })
})
