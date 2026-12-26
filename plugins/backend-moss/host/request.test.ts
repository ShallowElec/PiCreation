import type { CreativeInput, GenerateRequest } from '@picreation/plugin-api'
import { describe, expect, it } from 'vitest'
import { engineParams } from './request.ts'

const request: GenerateRequest = {
  kind: 'image',
  prompt: '灯塔',
  negative: '文字',
  model: '/m/sft_int8.safetensors',
  tier: 'high',
  vae: '/m/vae.safetensors',
  loras: [{ id: '/m/film.safetensors', strength: 0.8 }],
  sampler: 'euler',
  scheduler: 'moss',
  steps: 30,
  cfg: 3,
  shift: 5,
  seed: null,
  width: 1024,
  height: 768,
  dir: '/tmp/run',
}

describe('MOSS-Image layout prompts', () => {
  const generate = (regions: CreativeInput['regions'], overrides: Partial<GenerateRequest> = {}) =>
    engineParams(
      { ...request, ...overrides, creation: regions === undefined ? undefined : { regions } },
      { bundle: '/m/sft' },
      undefined,
      '/tmp/run/picture.png',
    ).generate
  const object = { label: 'object', caption: '蓝色山体', bbox: [0, 0, 1, 1] } satisfies NonNullable<CreativeInput['regions']>[number]

  it('matches the travel poster boxes in the MOSS-Image user guide', () => {
    const params = generate(
      [
        { label: 'text', caption: '深蓝色标题', text: 'EXPLORE', bbox: [128 / 1024, 96 / 1024, 896 / 1024, 224 / 1024] },
        { ...object, text: '旧文字', bbox: [224 / 1024, 320 / 1024, 800 / 1024, 896 / 1024] },
      ],
      { height: 1024, prompt: ' 旅行海报 ' },
    )
    expect(JSON.parse(String(params['prompt']))).toEqual({
      summary: { caption: '旅行海报', canvas: 'single' },
      items: [
        { label: 'text', caption: '深蓝色标题', text: 'EXPLORE', bbox: [-416, -384, -288, 384] },
        { label: 'object', caption: '蓝色山体', bbox: [-192, -288, 384, 288] },
      ],
      bbox_coord_space: 'abs_centralized',
      bbox_format: 'yxyx',
    })
  })

  it('uses each final dimension and keeps exact lettering', () => {
    const text = ' “你好”\n"Hello" '
    const params = generate([
      { label: 'character', caption: ' 船长 ', bbox: [0.1, 0.25, 0.6, 0.8] },
      { ...object, label: 'text', text },
    ])
    expect(JSON.parse(String(params['prompt']))).toMatchObject({
      items: [
        { label: 'character', caption: '船长', bbox: [-192, -410, 230, 102] },
        { label: 'text', caption: '蓝色山体', text, bbox: [-384, -512, 384, 512] },
      ],
    })
    expect(params).toMatchObject({
      width: 1024,
      height: 768,
      negative_prompt: '文字',
      loras: [{ path: '/m/film.safetensors', strength: 0.8 }],
    })
  })

  it('keeps subpixel boxes one pixel wide and high without crossing the canvas edges', () => {
    const params = generate([
      { ...object, bbox: [0, 0, 0.0001, 0.0001] },
      { ...object, bbox: [0.9999, 0.9999, 1, 1] },
    ])
    expect(JSON.parse(String(params['prompt']))).toMatchObject({
      items: [{ bbox: [-384, -512, -383, -511] }, { bbox: [383, 511, 384, 512] }],
    })
  })

  it('ignores legacy plugin regions and leaves a plain prompt untouched without a compiled layout', () => {
    const prompt = ' 灯塔\n'
    const plugins = { 'picreation.backend-moss': { regions: [object] } }
    for (const regions of [undefined, []]) expect(generate(regions, { prompt, plugins })['prompt']).toBe(prompt)
  })

  const invalid: [unknown, string][] = [
    ['bad', '区域列表'],
    [[null], '区域 1'],
    [[{ ...object, label: 'shape' }], '类型'],
    [[{ ...object, caption: ' ' }], '描述'],
    [[{ ...object, label: 'text', text: '\n' }], '显示的文字'],
    [[{ ...object, bbox: [0, 0, 1] }], '框'],
    [[{ ...object, bbox: [0, 0, '1', 1] }], '框'],
    [[{ ...object, bbox: [0, 0, 1, NaN] }], '框'],
    [[{ ...object, bbox: [-0.1, 0, 1, 1] }], '框'],
    [[{ ...object, bbox: [0, 0.8, 1, 0.7] }], '框'],
    [[{ ...object, bbox: [0, 0, 0, 1] }], '框'],
  ]
  it.each(invalid)('rejects invalid layout data %j', (regions, reason) => {
    expect(() => generate(regions as CreativeInput['regions'])).toThrow(reason)
  })

  it('requires an overall description and a valid canvas for a layout', () => {
    expect(() => generate([object], { prompt: ' ' })).toThrow('整体描述')
    expect(() => generate([object], { width: 1025 })).toThrow('16 的正整数倍')
  })
})

describe('engineParams', () => {
  it('loads the bundle with the single-file DiT and VAE in place of its own', () => {
    expect(engineParams(request, { bundle: '/m/sft', dit: '/m/sft_int8.safetensors' }, undefined, '/tmp/run/picture.png').load).toEqual({
      model: '/m/sft',
      tier: 'high',
      dit_file: '/m/sft_int8.safetensors',
      vae_file: '/m/vae.safetensors',
    })
  })

  it('loads the text encoder file, and the source’s VAE when the recipe names none', () => {
    const source = { bundle: '/m/config', dit: '/m/dit.safetensors', textEncoder: '/m/te.safetensors', vae: '/m/small.safetensors' }
    expect(engineParams({ ...request, vae: '' }, source, undefined, '/tmp/run/picture.png').load).toMatchObject({
      text_encoder_file: '/m/te.safetensors',
      vae_file: '/m/small.safetensors',
    })
  })

  it('asks for a random seed when the request leaves it open', () => {
    expect(engineParams(request, { bundle: '/m/sft' }, undefined, '/tmp/run/picture.png').generate['seed']).toBe(-1)
  })

  it('adds the edit LoRA when the request has reference pictures', () => {
    const params = engineParams(
      { ...request, references: ['/p/a.png'] },
      { bundle: '/m/sft' },
      '/m/edit.safetensors',
      '/tmp/run/picture.png',
    )
    expect(params.generate['loras']).toEqual([
      { path: '/m/film.safetensors', strength: 0.8 },
      { path: '/m/edit.safetensors', strength: 1 },
    ])
    expect(params.generate['references']).toEqual({ images: ['/p/a.png'] })
  })

  it('redraws only the masked area of the init picture', () => {
    const params = engineParams(
      { ...request, init: { path: '/p/a.png', strength: 1 }, mask: '/p/m.png' },
      { bundle: '/m/sft' },
      undefined,
      '/tmp/run/picture.png',
    )
    expect(params.generate).toMatchObject({ init_image: '/p/a.png', mask: '/p/m.png', denoise_strength: 1 })
  })

  it.each([
    [30, 1024, 768, 3],
    [8, 1024, 1024, 1],
    [30, 1536, 1024, 5],
  ])('previews every few of %i steps at %i×%i, less often for a big picture', (steps, width, height, every) => {
    const params = engineParams(
      { ...request, steps, width, height, preview: '/tmp/p.png' },
      { bundle: '/m/sft' },
      undefined,
      '/tmp/run/picture.png',
    )
    expect(params.generate).toMatchObject({ preview_output: '/tmp/p.png', preview_every: every })
  })

  it('refuses reference pictures when there is no edit LoRA to take them', () => {
    expect(() => engineParams({ ...request, references: ['/p/a.png'] }, { bundle: '/m/sft' }, undefined, '/tmp/run/picture.png')).toThrow(
      '编辑 LoRA',
    )
  })
})
