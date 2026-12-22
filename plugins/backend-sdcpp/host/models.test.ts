import { basename } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { ModelEntry } from '@picreation/plugin-api'
import type { Header } from './header.ts'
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
const tensors = (shapes: Record<string, number[]>): Header => ({ tensors: new Map(Object.entries(shapes)) })

const SDXL = entry('/m/sdxl.safetensors', { architecture: 'sdxl' })
/** GGUF files as the library has them, of no family and of the kind their folder says, named as nothing in particular. */
const FLUX = entry('/m/diffusion_models/model-Q8_0.gguf', { format: 'gguf' })
const WAN = entry('/m/unet/video-Q8_0.gguf', { format: 'gguf' })
const HEADERS = new Map<string, Header>([
  [FLUX.path, { architecture: 'flux', ...tensors({ 'img_in.weight': [3072, 64], 'double_blocks.0.x': [1], 'vector_in.x': [1] }) }],
  [WAN.path, { architecture: 'wan', ...tensors({ 'patch_embedding.weight': [1536, 16, 1, 2, 2] }) }],
])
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
      'a Flux GGUF its header names, with CLIP-L, T5-XXL and the Flux VAE',
      FLUX,
      ['--diffusion-model', FLUX.path, '--clip_l', CLIP_L.path, '--t5xxl', T5XXL.path, '--vae', FLUX_VAE.path],
    ],
    [
      'a Wan GGUF its header names, with UMT5 and the Wan 2.1 VAE',
      WAN,
      ['--diffusion-model', WAN.path, '--t5xxl', UMT5.path, '--vae', WAN_VAE.path],
    ],
  ])('starts sd-server for %s', (_, model, args) => {
    const run = choicesFrom([model, ...PARTS], HEADERS).runs.get(model.path)
    expect(run).toMatchObject({ args, missing: [] })
    expect(run!.bytes).toBe(model.size * (args.length / 2))
  })

  // The tensors that tell the real files apart, as Comfy-Org, comfyanonymous and city96 publish them; a GGUF file outside
  // a tool's folders is of no kind.
  const ofNoKind = { kind: 'other', format: 'gguf' } as const
  const LIBRARY: [ModelEntry, Header][] = [
    [
      entry('/m/1.safetensors', { kind: 'text-encoder', architecture: 'clip' }),
      tensors({ 'text_model.embeddings.token_embedding.weight': [49408, 1280] }),
    ],
    [
      entry('/m/clip_l.safetensors', { kind: 'text-encoder', architecture: 'clip' }),
      tensors({ 'text_model.embeddings.token_embedding.weight': [49408, 768] }),
    ],
    [entry('/m/umt5.gguf', ofNoKind), { architecture: 't5encoder', ...tensors({ 'token_embd.weight': [256384, 4096] }) }],
    [entry('/m/t5.gguf', ofNoKind), { architecture: 't5encoder', ...tensors({ 'token_embd.weight': [32128, 4096] }) }],
    [entry('/m/flux2-vae.safetensors', { kind: 'vae' }), tensors({ 'decoder.conv_in.weight': [512, 32, 3, 3] })],
    [entry('/m/flux-vae.safetensors', { kind: 'vae' }), tensors({ 'decoder.conv_in.weight': [512, 16, 3, 3] })],
    [entry('/m/wan-ti2v-vae.safetensors', { kind: 'vae' }), tensors({ 'decoder.conv1.weight': [1024, 48, 3, 3, 3] })],
    [entry('/m/wan-vae.safetensors', { kind: 'vae' }), tensors({ 'decoder.conv1.weight': [384, 16, 3, 3, 3] })],
  ]
  it.each<[string, ModelEntry, string[]]>([
    ['Flux', FLUX, ['/m/clip_l.safetensors', '/m/t5.gguf', '/m/flux-vae.safetensors']],
    ['Wan', WAN, ['/m/umt5.gguf', '/m/wan-vae.safetensors']],
  ])('tells the parts of %s by their headers from those of another family with names like theirs', (_, model, parts) => {
    const headers = new Map([...HEADERS, ...LIBRARY.map(([m, header]): [string, Header] => [m.path, header])])
    const run = choicesFrom([model, ...LIBRARY.map(([m]) => m)], headers).runs.get(model.path)
    expect(run!.args.filter((arg) => !arg.startsWith('--'))).toEqual([model.path, ...parts])
  })

  it('makes videos with a Wan GGUF, which the library takes for a picture model by its folder', () => {
    const found = choicesFrom([WAN], HEADERS)
    expect(found.runs.get(WAN.path)!.kind).toBe('video')
    expect(found.models[0]).toMatchObject({ family: 'wan', capabilities: ['text-to-video'] })
  })

  it('lists a model whose parts are not in the library, naming the parts it lacks', () => {
    const found = choicesFrom([FLUX, CLIP_L], HEADERS)
    expect(found.models[0]!.note).toContain('缺少 T5-XXL、Flux VAE')
    expect(found.runs.get(FLUX.path)!.missing).toEqual(['T5-XXL', 'Flux VAE'])
  })

  it.each<[string, ModelEntry, Header | undefined, string[] | null]>([
    ['a GGUF file of no family, as a whole checkpoint', entry('/m/x.gguf', { format: 'gguf' }), undefined, ['--model', '/m/x.gguf']],
    [
      'a GGUF file of no family named after Flux, as Flux',
      entry('/m/flux1-schnell.gguf', { format: 'gguf' }),
      undefined,
      ['--diffusion-model', '/m/flux1-schnell.gguf'],
    ],
    ['a GGUF file whose header names a family it does not run', entry('/m/x.gguf', { format: 'gguf' }), { architecture: 'hidream' }, null],
    ['a safetensors file of no known family', entry('/m/x.safetensors'), undefined, null],
    ['a pickled SD 1.5 checkpoint', entry('/m/x.ckpt', { format: 'ckpt', architecture: 'sd1' }), undefined, null],
    ['an SDXL diffusers folder', entry('/m/x', { format: 'folder', architecture: 'sdxl' }), undefined, null],
    ['an SDXL LoRA', entry('/m/x.safetensors', { kind: 'lora', architecture: 'sdxl' }), undefined, null],
    ['a text encoder', T5XXL, undefined, null],
  ])('offers %s', (_, model, header, args) => {
    const headers = new Map(header ? [[model.path, header]] : [])
    expect(choicesFrom([model], headers).runs.get(model.path)?.args ?? null).toEqual(args)
  })

  const ofFlux = { architecture: 'flux' }
  const ofWan = { kind: 'video', architecture: 'wan' } as const
  const flux = entry('/m/model.safetensors', ofFlux)
  const wan = entry('/m/model.safetensors', ofWan)
  it.each<[string, ModelEntry, Header | undefined, string]>([
    ['Wan 2.1 image-to-video, by its name', entry('/m/wan2.1_i2v_480p_14B_fp16.safetensors', ofWan), undefined, 'Wan 图生视频模型'],
    ['Wan image-to-video, by its image embedding', wan, tensors({ 'img_emb.proj.0.weight': [1280] }), 'Wan 图生视频模型'],
    [
      'Wan 2.2 image-to-video, by its 36 input channels',
      wan,
      tensors({ 'patch_embedding.weight': [5120, 36, 1, 2, 2] }),
      'Wan 图生视频模型',
    ],
    ['Wan 2.2 TI2V 5B, by its 48 input channels', wan, tensors({ 'patch_embedding.weight': [3072, 48, 1, 2, 2] }), 'Wan 2.2 TI2V'],
    ['Wan VACE, by its blocks', wan, tensors({ 'vace_blocks.0.after_proj.weight': [5120] }), 'Wan VACE'],
    [
      'an expert of Wan 2.2 A14B, by its name',
      entry('/m/wan2.2_t2v_high_noise_14B_fp8_scaled.safetensors', ofWan),
      undefined,
      'Wan 2.2 A14B',
    ],
    [
      'SD 3.5 without its text encoders',
      entry('/m/x.safetensors', { architecture: 'sd3' }),
      tensors({ 'joint_blocks.0.x': [1] }),
      'SD 3 的单独扩散模型',
    ],
    [
      "ComfyUI-GGUF's SDXL, the diffusion model alone",
      entry('/m/x.gguf', { format: 'gguf' }),
      { architecture: 'sdxl', ...tensors({ 'input_blocks.0.0.weight': [320] }) },
      'SDXL 的单独扩散模型',
    ],
    ['Flux Kontext, by its name', entry('/m/flux1-kontext-dev.safetensors', ofFlux), undefined, 'Flux Kontext'],
    ['Chroma, by its guidance layer', flux, tensors({ 'distilled_guidance_layer.in_proj.weight': [1] }), 'Chroma'],
    [
      'Flux.2, which has no input for CLIP-L',
      flux,
      tensors({ 'double_blocks.0.x': [1], 'img_in.weight': [6144, 128] }),
      'Flux.2 等不用 CLIP-L 的 Flux 模型',
    ],
    ['Flux Fill, by its 384 input channels', flux, tensors({ 'img_in.weight': [3072, 384] }), 'Flux Fill'],
    [
      'Flux Depth, by its 128 input channels',
      flux,
      tensors({ 'double_blocks.0.x': [1], 'vector_in.x': [1], 'img_in.weight': [3072, 128] }),
      'Flux Depth 和 Canny',
    ],
  ])('lists %s as not run yet, and does not run it', (_, model, header, what) => {
    const found = choicesFrom([model, ...PARTS], new Map(header ? [[model.path, header]] : []))
    expect(found.models[0]!.note).toContain(`暂不支持 ${what}`)
    expect(found.runs.get(model.path)).toMatchObject({ unsupported: what, args: [expect.any(String), model.path] })
  })
})
