import { describe, expect, it } from 'vitest'
import type { GenerateRequest } from '@picreation/plugin-api'
import type { Model } from './models.ts'
import { frames, progressOf, submission } from './request.ts'

const SDXL: Model = { name: 'sdxl', kind: 'image', args: [], bytes: 1, grid: 8, distilled: false, missing: [] }
const FLUX: Model = { ...SDXL, name: 'flux', grid: 16, distilled: true }
const WAN: Model = { ...SDXL, name: 'wan', kind: 'video', grid: 16 }

const request = (rest: Partial<GenerateRequest> = {}): GenerateRequest => ({
  kind: 'image',
  prompt: 'a cat',
  negative: '',
  model: '/m',
  tier: 'standard',
  vae: '',
  loras: [],
  sampler: 'euler',
  scheduler: 'automatic',
  steps: 20,
  cfg: 7,
  shift: 0,
  seed: 1,
  width: 1024,
  height: 1024,
  dir: '/out',
  ...rest,
})

const body = (r: GenerateRequest, model = SDXL) =>
  submission(r, model, { seed: 1, preview: false, init: 'aW5pdA==', mask: 'bWFzaw==' }).body

describe('a request in sd-server terms', () => {
  it.each([
    ['euler', 'euler'],
    ['euler_a', 'euler_a'],
    ['heun', 'heun'],
    ['dpm2', 'dpm2'],
    ['dpmpp_2s_a', 'dpm++2s_a'],
    ['dpmpp_2m', 'dpm++2m'],
    ['dpmpp_2m_sde', 'dpm++2m_sde'],
    ['ipndm', 'ipndm'],
    ['lcm', 'lcm'],
    ['ddim', 'ddim_trailing'],
    ['tcd', 'tcd'],
    ['lms', 'lms'],
  ])('samples with %s as sd.cpp names it, %s', (sampler, name) => {
    expect(body(request({ sampler }))).toMatchObject({ sample_params: { sample_method: name } })
  })

  it('refuses a sampler sd.cpp does not have', () => {
    expect(() => body(request({ sampler: 'unipc' }))).toThrow('stable-diffusion.cpp 没有采样器「unipc」')
  })

  it.each<[string, Model, object]>([
    ['an SDXL model as its CFG', SDXL, { txt_cfg: 3.5 }],
    ['a guidance-distilled Flux model as its distilled guidance, with CFG off', FLUX, { txt_cfg: 1, distilled_guidance: 3.5 }],
  ])('passes the CFG of %s', (_, model, guidance) => {
    expect((body(request({ cfg: 3.5 }), model)['sample_params'] as { guidance: object }).guidance).toEqual(guidance)
  })

  it('redraws the init picture by its strength, within the mask, at a size on the model grid', () => {
    expect(body(request({ init: { path: '/i.png', strength: 0.4 }, mask: '/m.png', width: 1021, height: 1030 }), FLUX)).toMatchObject({
      init_image: 'aW5pdA==',
      strength: 0.4,
      mask_image: 'bWFzaw==',
      width: 1024,
      height: 1024,
    })
  })

  it('draws the size under the one asked for where the nearest on its grid has more pixels than the model draws', () => {
    const klein = { ...FLUX, pixels: 2 ** 20 }
    expect(submission(request({ width: 1000, height: 1048 }), klein, { seed: 1, preview: false })).toMatchObject({
      width: 992,
      height: 1040,
    })
  })

  it.each([
    [5, 16, 81],
    [2, 16, 33],
    [2.1, 16, 37],
    [0.05, 16, 1],
  ])('makes %s s at %s frames a second Wan’s %s frames, 4k + 1 rounded up', (duration, fps, count) => {
    expect(frames(duration, fps)).toBe(count)
    const job = submission(request({ kind: 'video', duration, fps }), WAN, { seed: 1, preview: false, format: 'avi' })
    expect(job).toMatchObject({ route: 'vid_gen', body: { video_frames: count, fps, output_format: 'avi' } })
  })

  it.each([
    [
      { stage: 'sampling', completed: 5, total: 10 },
      { phase: '生成中', fraction: 0.45 },
    ],
    [
      { stage: 'vae_decode', completed: null, total: null },
      { phase: '解码', fraction: 0.9 },
    ],
    [{ stage: 'conditioning', completed: null, total: null }, { phase: '处理提示词' }],
  ])('reports a job at %o as %o', (p, progress) => {
    expect(progressOf(p)).toEqual(progress)
  })
})
