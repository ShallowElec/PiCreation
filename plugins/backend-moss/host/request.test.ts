import type { GenerateRequest } from '@picreation/plugin-api'
import { describe, expect, it } from 'vitest'
import { engineParams, explainError, errorCode } from './request.ts'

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

describe('MOSS errors', () => {
  it('recognizes only the engine diagnostic for the BF16 high exact-attention conflict', () => {
    const message =
      'tier high with attention exact on a bf16 DiT and text encoder is the Reference configuration; use tier reference, or 8-bit attention'
    expect(errorCode('invalid_argument', message)).toBe('incompatible_tier')
    expect(errorCode('invalid_argument', 'an image input is invalid')).toBe('invalid_argument')
  })

  it('gives a safe next action without exposing an engine diagnostic', () => {
    expect(
      explainError('incompatible_tier', 'tier high with attention exact on a bf16 DiT and text encoder is the Reference configuration'),
    ).toContain('请把质量改为「最高」')
    expect(explainError('io', 'could not open /home/alice/models/token-secret.safetensors')).not.toContain('/home/alice')
    expect(explainError('io', 'could not open /home/alice/models/token-secret.safetensors')).not.toContain('token-secret')
  })
})
