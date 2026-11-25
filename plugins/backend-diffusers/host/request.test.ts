import type { GenerateRequest } from '@picreation/plugin-api'
import { describe, expect, it } from 'vitest'
import { explain, progressOf, serverParams } from './request.ts'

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
const source = { path: '/m.safetensors', architecture: 'sd1' }

describe('the app’s request, in the server’s terms', () => {
  it('redraws a picture where its mask is white, and only with a picture to redraw', () => {
    const inpaint = serverParams({ ...request, init: { path: '/init.png', strength: 0.7 }, mask: '/mask.png' }, source, '/out/p.png')
    expect(inpaint).toMatchObject({ init: { path: '/init.png', strength: 0.7 }, mask: '/mask.png' })
    expect(serverParams({ ...request, mask: '/mask.png' }, source, '/out/p.png')).not.toHaveProperty('mask')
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
