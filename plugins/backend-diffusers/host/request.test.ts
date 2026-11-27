import type { GenerateRequest } from '@picreation/plugin-api'
import { describe, expect, it } from 'vitest'
import { estimate, explain, progressOf, serverParams } from './request.ts'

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
])

describe('the app’s request, in the server’s terms', () => {
  it('redraws a picture where its mask is white, and only with a picture to redraw', () => {
    const inpaint = serverParams({ ...request, init: { path: '/init.png', strength: 0.7 }, mask: '/mask.png' }, sources, '/out/p.png')
    expect(inpaint).toMatchObject({ init: { path: '/init.png', strength: 0.7 }, mask: '/mask.png' })
    expect(serverParams({ ...request, mask: '/mask.png' }, sources, '/out/p.png')).not.toHaveProperty('mask')
  })

  it('passes the LoRAs of the model’s family with their strengths, and refuses one of another family', () => {
    const lora = (id: string) => ({ ...request, loras: [{ id, strength: 0.8 }] })
    expect(serverParams(lora('/sd1-lora.safetensors'), sources, '/out/p.png')).toMatchObject({
      loras: [{ path: '/sd1-lora.safetensors', strength: 0.8 }],
    })
    expect(() => serverParams(lora('/sdxl-lora.safetensors'), sources, '/out/p.png')).toThrow('与模型不是同一系列')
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
