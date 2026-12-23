import { basename } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { GpuDevice, ModelEntry } from '@picreation/plugin-api'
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

  const card = (gb: number, rest: Partial<GpuDevice> = {}): GpuDevice => ({
    index: 0,
    name: 'GPU',
    vendor: 'nvidia',
    totalBytes: gb * 2 ** 30,
    ...rest,
  })

  // The tensors that tell the real files apart, as Comfy-Org, Black Forest Labs, comfyanonymous, city96, leejet and unsloth
  // publish them; a GGUF file outside a tool's folders is of no kind.
  const ofNoKind = { kind: 'other', format: 'gguf' } as const
  const flux2 = (width: number): Header =>
    tensors({ 'double_blocks.0.x': [1], 'double_stream_modulation_img.lin.weight': [6 * width], 'txt_in.weight': [3072, width] })
  const KLEIN = entry('/m/klein.gguf', ofNoKind)
  const QWEN = entry('/m/qwen-edit.gguf', ofNoKind)
  /** What its files from 2511 on have, and Qwen-Image's do not, beside the names both have. */
  const from2511 = { 'transformer_blocks.0.x': [1], __index_timestep_zero__: [0] }
  const LIBRARY: [ModelEntry, Header][] = [
    [KLEIN, flux2(7680)],
    [QWEN, { architecture: 'qwen_image', ...tensors(from2511) }],
    [entry('/m/qwen2.5-3b.gguf', ofNoKind), { architecture: 'qwen2vl', ...tensors({ 'token_embd.weight': [151936, 2048] }) }],
    [entry('/m/encoder.gguf', ofNoKind), { architecture: 'qwen2vl', ...tensors({ 'token_embd.weight': [152064, 3584] }) }],
    [entry('/m/3b-eyes.gguf', ofNoKind), { architecture: 'clip', ...tensors({ 'mm.2.weight': [2048, 5120] }) }],
    [entry('/m/eyes.gguf', ofNoKind), { architecture: 'clip', ...tensors({ 'mm.2.weight': [3584, 5120] }) }],
    [entry('/m/qwen3-vl.gguf', ofNoKind), { architecture: 'qwen3vl', ...tensors({ 'token_embd.weight': [151936, 2560] }) }],
    [entry('/m/qwen3-8b.gguf', ofNoKind), { architecture: 'qwen3', ...tensors({ 'token_embd.weight': [151936, 4096] }) }],
    [
      entry('/m/qwen_3_4b_fp4.safetensors', { kind: 'text-encoder' }),
      tensors({ 'model.embed_tokens.weight': [151936, 2560], 'model.layers.0.mlp.down_proj.comfy_quant': [27] }),
    ],
    [entry('/m/qwen_3_4b.safetensors', { kind: 'text-encoder' }), tensors({ 'model.embed_tokens.weight': [151936, 2560] })],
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
    [entry('/m/small_decoder.safetensors', { kind: 'vae' }), tensors({ 'conv_in.weight': [384, 32, 3, 3] })],
    [
      entry('/m/flux2-vae.safetensors', { kind: 'vae' }),
      tensors({ 'bn.running_mean': [128], 'encoder.conv_in.weight': [128, 3, 3, 3], 'decoder.conv_in.weight': [512, 32, 3, 3] }),
    ],
    [entry('/m/flux-vae.safetensors', { kind: 'vae' }), tensors({ 'decoder.conv_in.weight': [512, 16, 3, 3] })],
    [entry('/m/wan-ti2v-vae.safetensors', { kind: 'vae' }), tensors({ 'decoder.conv1.weight': [1024, 48, 3, 3, 3] })],
    [entry('/m/wan-vae.safetensors', { kind: 'vae' }), tensors({ 'decoder.conv1.weight': [384, 16, 3, 3, 3] })],
    [entry('/m/qwen_image_vae.safetensors', { kind: 'vae' }), tensors({ 'decoder.conv1.weight': [384, 16, 3, 3, 3] })],
  ]
  const ALL = new Map(LIBRARY.map(([file, header]) => [file.path, header]))
  it.each<[string, ModelEntry, string[]]>([
    ['Flux', FLUX, ['/m/clip_l.safetensors', '/m/t5.gguf', '/m/flux-vae.safetensors']],
    ['FLUX.2 klein 4B', KLEIN, ['/m/qwen_3_4b.safetensors', '/m/flux2-vae.safetensors']],
    ['Wan', WAN, ['/m/umt5.gguf', '/m/wan-vae.safetensors']],
    ['Qwen-Image-Edit-2511', QWEN, ['/m/encoder.gguf', '/m/eyes.gguf', '/m/qwen_image_vae.safetensors']],
  ])('tells the parts of %s by their headers from those of another family with names like theirs', (_, model, parts) => {
    const headers = new Map([...HEADERS, ...LIBRARY.map(([m, header]): [string, Header] => [m.path, header])])
    const run = choicesFrom([model, ...LIBRARY.map(([m]) => m)], headers).runs.get(model.path)
    expect(run!.args.filter((arg) => arg.startsWith('/'))).toEqual([model.path, ...parts])
  })

  it('runs Qwen-Image-Edit-2511 with the LoRAs made for it, none for its other versions, the second for angles alone', () => {
    const lora = (name: string) => entry(`/m/${name}.safetensors`, { kind: 'lora', architecture: 'qwen-image' })
    const loras = [
      'Qwen-Image-Lightning-4steps-V2.0',
      'Qwen-Image-Edit-2509-Lightning-4steps-V1.0-bf16',
      'Qwen-Image-Edit-2511-Lightning-8steps-V1.0-bf16',
      'Qwen-Image-Edit-2511-Lightning-4steps-V1.0-bf16',
      'qwen-image-edit-2511-multiple-angles-lora',
    ]
    const run = choicesFrom([QWEN, ...LIBRARY.map(([file]) => file), ...loras.map(lora)], ALL).runs.get(QWEN.path)!
    expect(run).toMatchObject({ steps: 4, shift: 3, grid: 32, missing: [], bytes: 6 * 2 ** 30 })
    expect(run.args.join(' ')).toContain('--model-args qwen_image_zero_cond_t=true')
    expect(run.loras).toEqual([
      { file: `/m/${loras[3]}.safetensors`, strength: 1 },
      { file: `/m/${loras[4]}.safetensors`, strength: 0.9, task: 'camera-angle' },
    ])
  })

  it('offers Qwen-Image-Edit-2511 for instructions and other angles, but on too small a card for neither', () => {
    const offered = (gb: number) => choicesFrom([QWEN], ALL, [card(gb)]).models
    expect(offered(8)).toEqual([
      expect.objectContaining({
        family: 'qwen-image-edit',
        capabilities: ['instruct-edit', 'camera-angle'],
        imageInputs: { mode: 'references', maxImages: 3 },
        limits: { pixels: { native: 2 ** 20, max: 2 ** 20 }, grid: 32 },
        lacking: ['Qwen2.5-VL 7B', 'Qwen2.5-VL 7B mmproj', 'Qwen-Image VAE', 'Lightning LoRA', 'Multiple-Angles LoRA'],
      }),
    ])
    expect(offered(6)).toEqual([expect.objectContaining({ capabilities: [], note: 'Qwen-Image-Edit · 1.0 GB · 需要 8 GB 显存' })])
  })

  it('offers FLUX.2 klein 4B to draw from words and pictures and to edit, with no setting it was not made for', () => {
    expect(choicesFrom([KLEIN], new Map(LIBRARY.map(([m, header]) => [m.path, header]))).models).toEqual([
      expect.objectContaining({
        family: 'flux2',
        capabilities: ['text-to-image', 'references', 'instruct-edit'],
        imageInputs: { mode: 'references', maxImages: 4 },
        takes: ['prompt', 'seed', 'size'],
        limits: { pixels: { native: 2 ** 20, max: 2 ** 20 } },
        lacking: ['Qwen3 4B', 'Flux.2 VAE'],
        note: '缺少 Qwen3 4B、Flux.2 VAE：在「模型库」中下载或导入',
      }),
    ])
  })

  const MAC = { vendor: 'apple', unified: true } as const
  it.each<[string, GpuDevice[], number]>([
    ['on a card of 8 GB, following up to four pictures', [card(8)], 4],
    ['on a card of 6 GB, following up to three', [card(6)], 3],
    ['on a Mac with 16 GB', [card(16, MAC)], 4],
  ])('edits with FLUX.2 klein 4B %s', (_, devices, maxImages) => {
    const { models, runs } = choicesFrom(
      LIBRARY.map(([m]) => m),
      new Map(LIBRARY.map(([m, header]) => [m.path, header])),
      devices,
    )
    const model = models.find((m) => m.id === KLEIN.path)
    expect(model).toMatchObject({
      capabilities: expect.arrayContaining(['instruct-edit']),
      imageInputs: { maxImages },
      note: 'Flux.2 · 1.0 GB',
    })
    expect(runs.get(KLEIN.path)!.needs).toBeUndefined()
  })

  it.each<[string, GpuDevice[], string]>([
    ['a card of 4 GB', [card(4)], '需要 6 GB 显存'],
    ['no card', [], '需要 6 GB 显存'],
    ['a Mac with 8 GB', [card(8, MAC)], '需要 16 GB 内存'],
  ])('lists FLUX.2 klein 4B on a machine with %s by what it needs, and offers it for no edit', (_, devices, needs) => {
    const { models, runs } = choicesFrom([KLEIN], new Map(LIBRARY.map(([m, header]) => [m.path, header])), devices)
    expect(models).toEqual([expect.objectContaining({ capabilities: ['text-to-image'], note: `Flux.2 · 1.0 GB · ${needs}` })])
    expect(runs.get(KLEIN.path)!.needs).toBe(needs)
  })

  it('makes videos with a Wan GGUF, which the library takes for a picture model by its folder', () => {
    const found = choicesFrom([WAN], HEADERS)
    expect(found.runs.get(WAN.path)!.kind).toBe('video')
    expect(found.models[0]).toMatchObject({ family: 'wan', capabilities: ['text-to-video'] })
  })

  it('lists a model whose parts are not in the library, naming the parts it lacks', () => {
    const found = choicesFrom([FLUX, CLIP_L], HEADERS)
    expect(found.models[0]).toMatchObject({ lacking: ['T5-XXL', 'Flux VAE'], note: expect.stringContaining('缺少 T5-XXL、Flux VAE') })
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
      'Qwen-Image-Edit from before 2511, which does not mark the time of its pictures',
      entry('/m/x.gguf', { format: 'gguf', architecture: 'qwen-image-edit' }),
      { architecture: 'qwen_image', ...tensors({ 'transformer_blocks.0.x': [1] }) },
      'Qwen-Image-Edit 2511 以外的版本',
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
    ['FLUX.2 klein 9B, by its wider text input', entry('/m/x.gguf', ofNoKind), flux2(12288), 'FLUX.2 klein 9B'],
    ['FLUX.2 dev, which its header names flux', entry('/m/x.gguf', ofNoKind), { architecture: 'flux', ...flux2(15360) }, 'FLUX.2 dev'],
    [
      'the model klein 4B was distilled from, by its name',
      entry('/m/flux-2-klein-base-4b.safetensors', { architecture: 'flux2' }),
      flux2(7680),
      'FLUX.2 klein Base',
    ],
    [
      'Flux.3, by its picture input',
      entry('/m/flux3-image-klein.gguf', ofNoKind),
      tensors({ 'emb_in.image.weight': [3072, 128] }),
      'Flux.3',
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
    expect(found.models[0]!.capabilities ?? []).not.toContain('instruct-edit')
    expect(found.runs.get(model.path)).toMatchObject({ unsupported: what, args: [expect.any(String), model.path] })
  })
})
