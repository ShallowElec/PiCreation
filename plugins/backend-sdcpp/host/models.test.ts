import { basename } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { ModelEntry } from '@picreation/plugin-api'
import { choicesFrom } from './models.ts'

const entry = (path: string, rest: Partial<ModelEntry> = {}): ModelEntry => ({
  id: `path:${path}`,
  path,
  copies: [],
  kind: 'model',
  format: 'safetensors',
  size: 2 ** 30,
  modified: 1,
  downloaded: false,
  source: {},
  card: { name: basename(path) },
  ...rest,
})

const SDXL = entry('/m/sdxl.safetensors', { architecture: 'sdxl' })
const FLUX = entry('/m/flux1-dev-Q8_0.gguf', { format: 'gguf', architecture: 'flux' })
const WAN = entry('/m/wan2.1_t2v_1.3B_fp16.safetensors', { kind: 'video', architecture: 'wan' })
const CLIP_G = entry('/m/clip_g.safetensors', { kind: 'text-encoder', architecture: 'clip' })
const CLIP_L = entry('/m/clip_l.safetensors', { kind: 'text-encoder', architecture: 'clip' })
const UMT5 = entry('/m/umt5-xxl-encoder-Q8_0.gguf', { kind: 'text-encoder', format: 'gguf' })
const T5XXL = entry('/m/t5xxl_fp16.safetensors', { kind: 'text-encoder', architecture: 't5' })
const WAN22_VAE = entry('/m/wan2.2_vae.safetensors', { kind: 'vae' })
const FLUX_VAE = entry('/m/ae.safetensors', { kind: 'vae' })
const WAN_VAE = entry('/m/wan_2.1_vae.safetensors', { kind: 'vae' })
/** Each wrong part listed before the right one, so only telling them apart picks the right one. */
const PARTS = [CLIP_G, UMT5, T5XXL, WAN22_VAE, FLUX_VAE, WAN_VAE, CLIP_L]

describe('the models sd-server runs', () => {
  it.each<[string, ModelEntry, string[]]>([
    ['an SDXL checkpoint, on its own', SDXL, ['--model', SDXL.path]],
    [
      'a Flux GGUF, with CLIP-L, T5-XXL and the Flux VAE',
      FLUX,
      ['--diffusion-model', FLUX.path, '--clip_l', CLIP_L.path, '--t5xxl', T5XXL.path, '--vae', FLUX_VAE.path],
    ],
    ['a Wan 2.1 model, with UMT5 and the Wan 2.1 VAE', WAN, ['--diffusion-model', WAN.path, '--t5xxl', UMT5.path, '--vae', WAN_VAE.path]],
  ])('starts sd-server for %s', (_, model, args) => {
    const run = choicesFrom([model, ...PARTS]).runs.get(model.path)
    expect(run).toMatchObject({ args, missing: [] })
    expect(run!.bytes).toBe(model.size * (args.length / 2))
  })

  it('lists a model whose parts are not in the library, naming the parts it lacks', () => {
    const found = choicesFrom([FLUX, CLIP_L])
    expect(found.models[0]!.note).toContain('缺少 T5-XXL、Flux VAE')
    expect(found.runs.get(FLUX.path)!.missing).toEqual(['T5-XXL', 'Flux VAE'])
  })

  it.each<[string, ModelEntry, string[] | null]>([
    ['a GGUF file of no known family, as a whole checkpoint', entry('/m/x.gguf', { format: 'gguf' }), ['--model', '/m/x.gguf']],
    ['a safetensors file of no known family', entry('/m/x.safetensors'), null],
    ['a pickled SD 1.5 checkpoint', entry('/m/x.ckpt', { format: 'ckpt', architecture: 'sd1' }), null],
    ['an SDXL diffusers folder', entry('/m/x', { format: 'folder', architecture: 'sdxl' }), null],
    ['an SDXL LoRA', entry('/m/x.safetensors', { kind: 'lora', architecture: 'sdxl' }), null],
    ['a text encoder', T5XXL, null],
  ])('offers %s', (_, model, args) => {
    expect(choicesFrom([model]).runs.get(model.path)?.args ?? null).toEqual(args)
  })
})
