import { join } from 'node:path'
import type { GenerateRequest, GpuDevice, StudioSpec } from '@picreation/plugin-api'
import { describe, expect, it } from 'vitest'
import { checkStudio, studioCall } from './studio.ts'

const qwen = { architecture: 'qwen-image-layered', path: '/local/qwen', size: 58e9 }
const light = { architecture: 'ic-light', path: '/local/sd', size: 3e9, offsets: { light: '/local/fc', background: '/local/fbc' } }
const request = (studio: StudioSpec, media = ['source']): GenerateRequest => ({
  kind: 'image',
  creation: { studio },
  media,
  planning: true,
  model: studio.kind === 'relight' ? 'ic-light-sd15' : qwen.path,
  prompt: '',
  negative: '',
  seed: 12,
  steps: 25,
  cfg: 1,
  shift: 0,
  width: 511,
  height: 513,
  dir: '/out',
  tier: '',
  sampler: '',
  scheduler: '',
  vae: '',
  loras: [],
})
const layered = { kind: 'layered', layers: 3, resolution: 640 } as const
const relight = { kind: 'relight', mode: 'light', x: 0.23, y: 0.8, color: '#ED7D3A', strength: 0.7 } as const
const gpu: GpuDevice = { index: 0, vendor: 'nvidia', name: 'GPU', totalBytes: 16 * 2 ** 30, computeCapability: '8.6' }

describe('local studio requests', () => {
  it('keeps the source and orders all layers after a separate composite, without forcing the planning size', () => {
    const call = studioCall(request(layered), qwen, '/out/composite.png')
    expect(call).toMatchObject({
      method: 'layered',
      params: {
        input: 'source',
        seed: 12,
        steps: 25,
        layers: 3,
        resolution: 640,
        output: '/out/composite.png',
        files: [1, 2, 3].map((n) => join('/out', `layer-${n}.png`)),
      },
    })
    expect(call.params).not.toHaveProperty('width')
    expect(() => studioCall(request({ ...layered, layers: 9 }), qwen, 'out')).toThrow('2 至 8')
    expect(() => studioCall(request(layered), light, 'out')).toThrow('不能执行')
    expect(() => studioCall({ ...request(layered), init: { path: 'extra', strength: 1 } }, qwen, 'out')).toThrow('其他输入')
  })

  it('selects FC or FBC from the actual inputs and refuses missing weights instead of substituting another mode', () => {
    const foreground = studioCall(request(relight), light, 'out')
    expect(foreground).toMatchObject({
      method: 'relight',
      params: { model: { path: light.path, offset: '/local/fc' }, input: 'source', x: 0.23, y: 0.8, color: '#ED7D3A', strength: 0.7 },
    })
    expect(foreground.params).not.toHaveProperty('background')
    const spec = { ...relight, mode: 'background' } as const
    const withBackground = request(spec, ['foreground', 'backdrop'])
    expect(studioCall(withBackground, light, 'out')).toMatchObject({
      method: 'relight',
      params: { model: { offset: '/local/fbc' }, input: 'foreground', background: 'backdrop' },
    })
    expect(() => studioCall(withBackground, { ...light, offsets: { light: '/local/fc' } }, 'out')).toThrow('FBC')
    expect(() => studioCall(request(spec), light, 'out')).toThrow('背景图')
    expect(() => studioCall(request({ ...relight, color: '#F0A' }), light, 'out')).toThrow('颜色')
    expect(() => studioCall(request({ ...relight, strength: 0 }), light, 'out')).toThrow('强度')
    expect(() => studioCall(request({ ...relight, x: NaN }), light, 'out')).toThrow('位置')
  })

  it('rejects hardware that cannot run the selected native pipeline even with offload, and checks paths only on real runs', async () => {
    const gib = 2 ** 30
    const older = { ...gpu, computeCapability: '7.5' }
    const layers = request(layered)
    await expect(checkStudio(layers, [], 64 * gib)).rejects.toThrow('NVIDIA')
    await expect(checkStudio(layers, [older], 64 * gib)).rejects.toThrow('BF16')
    await expect(checkStudio(layers, [gpu], 32 * gib)).rejects.toThrow('内存')
    await expect(checkStudio(layers, [{ ...gpu, totalBytes: 6 * gib }], 64 * gib)).rejects.toThrow('显存')
    await checkStudio(request(relight), [older], 8 * gib)
    await checkStudio(layers, [gpu], 64 * gib)
    const { planning: _, ...run } = layers
    await expect(checkStudio(run, [gpu], 64 * gib)).rejects.toThrow('找不到输入图片')
  })
})
