import type { GenerateRequest } from '@picreation/plugin-api'
import { describe, expect, it } from 'vitest'
import { estimate, explain, progressOf, serverCall } from './request.ts'

const request: GenerateRequest = {
  kind: 'image',
  prompt: 'a lighthouse',
  negative: '',
  model: '/m.safetensors',
  tier: 'standard',
  vae: '',
  loras: [],
  sampler: 'euler',
  scheduler: 'normal',
  steps: 20,
  cfg: 5,
  shift: 0,
  seed: 1,
  width: 512,
  height: 512,
  dir: '/out',
}
const sources = new Map([
  ['/m.safetensors', { path: '/m.safetensors', architecture: 'sd1', size: 1 }],
  ['/sd1-lora.safetensors', { path: '/sd1-lora.safetensors', architecture: 'sd1', size: 1 }],
  ['/sdxl-lora.safetensors', { path: '/sdxl-lora.safetensors', architecture: 'sdxl', size: 1 }],
  ['/birefnet.safetensors', { path: '/birefnet.safetensors', architecture: 'birefnet', size: 1 }],
  ['/sam2/model.safetensors', { path: '/sam2/model.safetensors', architecture: 'sam2', size: 1 }],
  ['/qwen-edit', { path: '/qwen-edit', architecture: 'qwen-image-edit', size: 1 }],
  ['/qwen-lora.safetensors', { path: '/qwen-lora.safetensors', architecture: 'qwen-image', size: 1 }],
])
/** The `generate` params of `r`. */
const serverParams = (r: GenerateRequest) => serverCall(r, sources, '/out/p.png').params

describe('the app’s request, in the server’s terms', () => {
  it('redraws a picture where its mask is white, and only with a picture to redraw', () => {
    const inpaint = serverParams({ ...request, init: { path: '/init.png', strength: 0.7 }, mask: '/mask.png' })
    expect(inpaint).toMatchObject({ init: { path: '/init.png', strength: 0.7 }, mask: '/mask.png' })
    expect(serverParams({ ...request, mask: '/mask.png' })).not.toHaveProperty('mask')
  })

  it('passes the LoRAs of the model’s family with their strengths, and refuses one of another family', () => {
    const lora = (id: string) => ({ ...request, loras: [{ id, strength: 0.8 }] })
    expect(serverParams(lora('/sd1-lora.safetensors'))).toMatchObject({
      loras: [{ path: '/sd1-lora.safetensors', strength: 0.8 }],
    })
    expect(() => serverParams(lora('/sdxl-lora.safetensors'))).toThrow('与模型不是同一系列')
  })

  it('gives an edit model the LoRAs of the model it was trained from', () => {
    const edit = {
      ...request,
      task: 'instruct-edit',
      model: '/qwen-edit',
      media: ['/in.png'],
      loras: [{ id: '/qwen-lora.safetensors', strength: 1 }],
    }
    expect(serverParams(edit)).toMatchObject({ loras: [{ path: '/qwen-lora.safetensors', strength: 1 }] })
  })

  it.each([
    [
      'remove-background',
      { model: '/birefnet.safetensors', media: ['/in.png'] },
      { method: 'remove_background', params: { model: sources.get('/birefnet.safetensors'), input: '/in.png', output: '/out/p.png' } },
    ],
    [
      'segment',
      {
        model: '/sam2/model.safetensors',
        media: ['/in.png'],
        params: {
          points: [
            { x: 3, y: 4, include: true },
            { x: 5, y: 6, include: false },
            { x: 7, y: 8 },
          ],
        },
      },
      {
        method: 'segment',
        params: {
          model: sources.get('/sam2/model.safetensors'),
          input: '/in.png',
          points: [
            { x: 3, y: 4, include: true },
            { x: 5, y: 6, include: false },
            { x: 7, y: 8, include: true },
          ],
          output: '/out/p.png',
        },
      },
    ],
    [
      'instruct-edit',
      { model: '/qwen-edit', references: ['/in.png'], prompt: 'make it dusk' },
      {
        method: 'generate',
        params: { model: sources.get('/qwen-edit'), reference: '/in.png', prompt: 'make it dusk', steps: 40, cfg: 4, output: '/out/p.png' },
      },
    ],
    [
      'inpaint',
      { init: { path: '/in.png', strength: 0.5 }, mask: '/m.png' },
      { method: 'generate', params: { init: { path: '/in.png', strength: 0.5 }, mask: '/m.png' } },
    ],
  ] as const)('a %s request becomes the server call for that task', (task, rest, call) => {
    expect(serverCall({ ...request, task, ...rest } as GenerateRequest, sources, '/out/p.png')).toMatchObject(call)
  })

  it.each([
    ['no picture to cut out', { task: 'remove-background', model: '/birefnet.safetensors' }, '没有收到要处理的图片'],
    [
      'no point to select at',
      { task: 'segment', model: '/sam2/model.safetensors', media: ['/in.png'], params: { points: [] } },
      '点一个点',
    ],
    [
      'a point without pixels',
      { task: 'segment', model: '/sam2/model.safetensors', media: ['/in.png'], params: { points: [{ x: 1 }] } },
      '以像素计的 x 和 y',
    ],
    ['a task it has no method for', { task: 'video-upscale', media: ['/in.mp4'] }, '不能执行「video-upscale」'],
  ] as const)('refuses a task request with %s, saying why', (_, rest, why) => {
    expect(() => serverCall({ ...request, ...rest } as GenerateRequest, sources, '/out/p.png')).toThrow(why)
  })
})

describe('the GPU memory a run asks for', () => {
  const GiB = 2 ** 30
  it.each([
    ['an SDXL file', 6.5 * GiB, 'image', 9.5 * GiB],
    ['a Flux folder', 31 * GiB, 'image', 34 * GiB],
    ['a video folder, whose frames need more room', 16 * GiB, 'video', 22 * GiB],
  ] as const)('is the size on disk of %s and the room the run needs besides', (_, size, kind, bytes) => {
    expect(estimate(size, kind)).toBe(bytes)
  })
})

describe('what the server says, in the app’s terms', () => {
  it.each([
    [{ phase: 'load' }, { phase: '加载模型' }],
    [
      { phase: 'sample', step: 10, steps: 20 },
      { phase: '采样', fraction: 0.475 },
    ],
    [
      { phase: 'decode', step: 20, steps: 20 },
      { phase: '解码', fraction: 0.95 },
    ],
    [
      { phase: 'sample', step: 4, steps: 8, preview: true },
      { phase: '采样', fraction: 0.475, preview: true },
    ],
  ])('reports %o as %o, short of done until the picture is written', (event, progress) => {
    expect(progressOf({ id: 1, event: 'progress', ...event })).toEqual(progress)
  })

  it('tells the user to make the picture smaller when the GPU runs out of memory', () => {
    expect(explain('out_of_memory', 'CUDA out of memory. Tried to allocate 2.00 GiB')).toMatch(/^显存不足：请减小尺寸/)
  })
})
