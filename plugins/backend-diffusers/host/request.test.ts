import { describe, expect, it } from 'vitest'
import { explain, progressOf } from './request.ts'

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
  ])('reports %o as %o, short of done until the picture is written', (event, progress) => {
    expect(progressOf({ id: 1, event: 'progress', ...event })).toEqual(progress)
  })

  it('tells the user to make the picture smaller when the GPU runs out of memory', () => {
    expect(explain('out_of_memory', 'CUDA out of memory. Tried to allocate 2.00 GiB')).toMatch(/^显存不足：请减小尺寸/)
  })
})
