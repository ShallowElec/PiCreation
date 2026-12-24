import { basename } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { GpuDevice, ModelEntry, ModelHeader } from '@picreation/plugin-api'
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
const tensors = (shapes: Record<string, number[]>, architecture?: string, metadata: Record<string, string> = {}): ModelHeader => ({
  metadata: { ...metadata, ...(architecture ? { 'general.architecture': architecture } : {}) },
  tensors: new Map(Object.entries(shapes)),
  whole: true,
})

const SDXL = entry('/m/sdxl.safetensors', { architecture: 'sdxl' })
/** GGUF files as the library has them, of no family and of the kind their folder says, named as nothing in particular. */
const FLUX = entry('/m/diffusion_models/model-Q8_0.gguf', { format: 'gguf' })
const WAN = entry('/m/unet/video-Q8_0.gguf', { format: 'gguf' })
const HEADERS = new Map<string, ModelHeader>([
  [FLUX.path, tensors({ 'img_in.weight': [3072, 64], 'double_blocks.0.x': [1], 'vector_in.x': [1] }, 'flux')],
  [WAN.path, tensors({ 'patch_embedding.weight': [1536, 16, 1, 2, 2] }, 'wan')],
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
  const flux2 = (width: number, architecture?: string, metadata?: Record<string, string>): ModelHeader =>
    tensors(
      { 'double_blocks.0.x': [1], 'double_stream_modulation_img.lin.weight': [6 * width], 'txt_in.weight': [3072, width] },
      architecture,
      metadata,
    )
  const KLEIN = entry('/m/klein.gguf', ofNoKind)
  const QWEN = entry('/m/qwen-edit.gguf', ofNoKind)
  /** What its files from 2511 on have, and Qwen-Image's do not, beside the names both have. */
  const from2511 = { 'transformer_blocks.0.x': [1], __index_timestep_zero__: [0] }
  const READER = { 'token_embd.weight': [152064, 3584] }
  const EYES = { 'mm.2.weight': [3584, 5120], 'v.blk.0.ffn_gate.weight': [3420, 1280] }
  const LIBRARY: [ModelEntry, ModelHeader][] = [
    [KLEIN, flux2(7680)],
    [QWEN, tensors(from2511, 'qwen_image')],
    [entry('/m/qwen2.5-3b.gguf', ofNoKind), tensors({ 'token_embd.weight': [151936, 2048] }, 'qwen2vl')],
    [entry('/m/2-7b.gguf', ofNoKind), tensors(READER, 'qwen2vl', { 'general.name': 'Qwen2 VL 7B Instruct' })],
    [entry('/m/Qwen2-VL-7B-Instruct-Q4_K_M.gguf', ofNoKind), tensors(READER, 'qwen2vl')],
    [entry('/m/encoder-f16.gguf', { ...ofNoKind, size: 2 ** 34 }), tensors(READER, 'qwen2vl')],
    [entry('/m/encoder.gguf', ofNoKind), tensors(READER, 'qwen2vl', { 'general.name': 'Qwen2.5 VL 7B Instruct' })],
    [entry('/m/2-7b-eyes.gguf', ofNoKind), tensors({ 'mm.2.weight': [3584, 5120] }, 'clip')],
    [entry('/m/3b-eyes.gguf', ofNoKind), tensors({ 'mm.2.weight': [2048, 5120] }, 'clip')],
    [entry('/m/eyes.gguf', ofNoKind), tensors(EYES, 'clip')],
    [entry('/m/qwen3-vl.gguf', ofNoKind), tensors({ 'token_embd.weight': [151936, 2560] }, 'qwen3vl')],
    [entry('/m/qwen3-8b.gguf', ofNoKind), tensors({ 'token_embd.weight': [151936, 4096] }, 'qwen3')],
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
    [entry('/m/umt5.gguf', ofNoKind), tensors({ 'token_embd.weight': [256384, 4096] }, 't5encoder')],
    [entry('/m/t5.gguf', ofNoKind), tensors({ 'token_embd.weight': [32128, 4096] }, 't5encoder')],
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
  ])('tells the parts of %s by their headers from those of another family, and takes the smallest that fits', (_, model, parts) => {
    const headers = new Map([...HEADERS, ...LIBRARY.map(([m, header]): [string, ModelHeader] => [m.path, header])])
    const run = choicesFrom([model, ...LIBRARY.map(([m]) => m)], headers).runs.get(model.path)
    expect(run!.args.filter((arg) => arg.startsWith('/'))).toEqual([model.path, ...parts])
  })

  it.each<[string, Record<string, number>, string]>([
    ['the smallest of at least 4 bits a weight', { Q8_0: 8.5, Q2_K: 3.2, Q4_K_M: 4.9 }, 'Qwen3-4B-Q4_K_M.gguf'],
    ['the largest when all have less', { IQ1_S: 2.1, Q2_K: 3.2 }, 'Qwen3-4B-Q2_K.gguf'],
    ['none trained on to compare texts', { 'embedding-Q4_K_M': 4.7, 'Reranker-Q4_K_M': 4.7, Q8_0: 8.5 }, 'Qwen3-4B-Q8_0.gguf'],
  ])('reads the words for FLUX.2 klein 4B with %s, and names the file', (_, bits, name) => {
    const shape = [151936, 2560]
    const files = Object.entries(bits).map(([type, each]) =>
      entry(`/m/Qwen3-4B-${type}.gguf`, { ...ofNoKind, size: (each * shape[0]! * shape[1]!) / 8 }),
    )
    const vae = entry('/m/flux2-vae.safetensors', { kind: 'vae' })
    const headers = new Map([
      ...ALL,
      ...files.map((m): [string, ModelHeader] => [m.path, tensors({ 'token_embd.weight': shape }, 'qwen3')]),
    ])
    const found = choicesFrom([KLEIN, vae, ...files], headers)
    expect(found.runs.get(KLEIN.path)!.args).toContain(`/m/${name}`)
    expect(found.models[0]!.note).toContain(`文本编码器 ${name}`)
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
      { name: 'Lightning LoRA', file: `/m/${loras[3]}.safetensors`, strength: 1 },
      { name: 'Multiple-Angles LoRA', file: `/m/${loras[4]}.safetensors`, strength: 0.9, task: 'camera-angle' },
    ])
  })

  it('offers Qwen-Image-Edit-2511 for instructions and other angles', () => {
    expect(choicesFrom([QWEN], ALL, [card(8)]).models).toEqual([
      expect.objectContaining({
        family: 'qwen-image-edit',
        capabilities: ['instruct-edit', 'camera-angle'],
        // It is shown what to take away, and not asked to put something in its place.
        selection: {
          erase: {
            as: 'outline',
            colour: '#ff00ff',
            words:
              'Remove the object inside the magenta outline, and the outline itself. Fill its place with the background that is behind it.',
          },
        },
        imageInputs: { mode: 'references', maxImages: 3 },
        limits: { pixels: { native: 2 ** 20, max: 2 ** 20 }, grid: 32 },
        lacking: ['Qwen2.5-VL 7B', 'Qwen2.5-VL 7B mmproj', 'Qwen-Image VAE', 'Lightning LoRA', 'Multiple-Angles LoRA'],
      }),
    ])
  })

  it('offers FLUX.2 klein 4B to draw from words and pictures and to edit, with no setting it was not made for', () => {
    expect(choicesFrom([KLEIN], ALL).models).toEqual([
      expect.objectContaining({
        family: 'flux2',
        capabilities: ['text-to-image', 'references', 'instruct-edit'],
        selection: {
          redraw: {
            as: 'fill',
            colour: '#ff00ff',
            words:
              "Paint this into the magenta area: {prompt}. It is whole, fits inside the area, has its natural colours and stands in the picture's own light and perspective. The background continues around it, and no magenta is left.",
          },
          erase: {
            as: 'fill',
            colour: '#ff00ff',
            words: 'The magenta area is a hole in the picture. Fill it with the background that continues around it. Put no object there.',
          },
          extend: {
            as: 'fill',
            colour: '#ff00ff',
            words:
              'The magenta margins of this picture are empty. Continue the picture into them, up to its new edges: {prompt}. There is no frame, no border and no magenta left, and nothing in the picture is repeated.',
          },
        },
        imageInputs: { mode: 'references', maxImages: 4 },
        takes: ['prompt', 'seed', 'size'],
        limits: { pixels: { native: 2 ** 20, max: 2 ** 20 }, grid: 16 },
        lacking: ['Qwen3 4B', 'Flux.2 VAE'],
        note: '缺少 Qwen3 4B、Flux.2 VAE：在「模型库」中下载或导入',
      }),
    ])
  })

  const MAC = { vendor: 'apple', unified: true } as const
  it.each<[string, GpuDevice[], number]>([
    ['on a card of 8 GB, following up to four pictures', [card(8)], 4],
    ['on a card of 6 GB, following up to two', [card(6)], 2],
    ['on a Mac with 16 GB', [card(16, MAC)], 4],
    ['on a card whose driver says 4 GB or more, up to 6', [card(4, { mostBytes: 6 * 2 ** 30 })], 2],
  ])('edits with FLUX.2 klein 4B %s', (_, devices, maxImages) => {
    const library = LIBRARY.map(([m]) => m)
    const model = choicesFrom(library, ALL, devices).models.find((m) => m.id === KLEIN.path)
    expect(model).toMatchObject({ capabilities: expect.arrayContaining(['instruct-edit']), imageInputs: { maxImages } })
    expect(model).not.toHaveProperty('unfit')
  })

  it.each<[string, Partial<ModelEntry>, Record<string, string>, string]>([
    ['nothing says which klein it is', {}, {}, 'Flux.2 · 1.0 GB · 按 klein 4B 运行 · '],
    ['its header says so', {}, { 'general.name': 'FLUX.2 klein 4B' }, 'Flux.2 · 1.0 GB · '],
    ['it came from its page', { source: { page: 'https://huggingface.co/x/FLUX.2-klein-4B-GGUF' } }, {}, 'Flux.2 · 1.0 GB · '],
  ])('notes on a model of the shapes klein 4B and Base share what it is run as, where %s', (_, rest, metadata, note) => {
    const headers = new Map(ALL).set(KLEIN.path, flux2(7680, undefined, metadata))
    const library = [{ ...KLEIN, ...rest }, ...LIBRARY.slice(1).map(([m]) => m)]
    expect(choicesFrom(library, headers).models.find((m) => m.id === KLEIN.path)?.note).toBe(`${note}文本编码器 qwen_3_4b.safetensors`)
  })

  it.each<[string, ModelEntry, GpuDevice[], string]>([
    ['FLUX.2 klein 4B on a machine with a card of 4 GB', KLEIN, [card(4)], '该模型需要 6 GB 显存'],
    ['FLUX.2 klein 4B on a machine with no card', KLEIN, [], '该模型需要 6 GB 显存'],
    ['FLUX.2 klein 4B on a Mac with 8 GB', KLEIN, [card(8, MAC)], '该模型需要 16 GB 内存'],
    ['Qwen-Image-Edit-2511 on a machine with a card of 6 GB', QWEN, [card(6)], '该模型需要 8 GB 显存'],
  ])('lists %s as unfit, and for nothing it could do', (_, model, devices, unfit) => {
    const found = choicesFrom([model], ALL, devices)
    expect(found.models).toEqual([expect.objectContaining({ capabilities: [], unfit })])
    expect(found.models[0]).not.toHaveProperty('lacking')
    expect(found.runs.get(model.path)!.unfit).toBe(unfit)
  })

  it('says which build runs a model that is too large only for the cards of the build in use', () => {
    const [small, radeon] = [card(4), card(16, { vendor: 'other' })]
    expect(choicesFrom([KLEIN], ALL, [small], [small, radeon]).models[0]!.unfit).toBe('CUDA 版只用 NVIDIA 显卡，改用 Vulkan 版')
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

  it.each<[string, ModelEntry, ModelHeader | undefined, string[] | null]>([
    ['a GGUF file of no family, as a whole checkpoint', entry('/m/x.gguf', { format: 'gguf' }), undefined, ['--model', '/m/x.gguf']],
    [
      'a GGUF file of no family named after Flux, as Flux',
      entry('/m/flux1-schnell.gguf', { format: 'gguf' }),
      undefined,
      ['--diffusion-model', '/m/flux1-schnell.gguf'],
    ],
    [
      'a GGUF file of Qwen-Image with its text encoder, as a whole checkpoint',
      entry('/m/x.gguf', { format: 'gguf' }),
      tensors({ 'model.diffusion_model.txt_norm.weight': [3584], 'text_encoders.llm.model.norm.weight': [3584] }),
      ['--model', '/m/x.gguf'],
    ],
    [
      'a GGUF file of Lumina 2 with its text encoder, as a whole checkpoint',
      entry('/m/x.gguf', { format: 'gguf' }),
      tensors({ 'model.diffusion_model.noise_refiner.0.x': [1], 'cond_stage_model.model.norm.weight': [2304] }),
      ['--model', '/m/x.gguf'],
    ],
    ['a GGUF file whose header names a family it does not run', entry('/m/x.gguf', { format: 'gguf' }), tensors({}, 'hidream'), null],
    ['a safetensors file of no known family', entry('/m/x.safetensors'), undefined, null],
    ['a pickled SD 1.5 checkpoint', entry('/m/x.ckpt', { format: 'ckpt', architecture: 'sd1' }), undefined, null],
    ['an SDXL diffusers folder', entry('/m/x', { format: 'folder', architecture: 'sdxl' }), undefined, null],
    ['an SDXL LoRA', entry('/m/x.safetensors', { kind: 'lora', architecture: 'sdxl' }), undefined, null],
    ['a text encoder', T5XXL, undefined, null],
  ])('offers %s', (_, model, header, args) => {
    const headers = new Map(header ? [[model.path, header]] : [])
    const run = choicesFrom([model], headers).runs.get(model.path)
    expect([run?.args ?? null, run?.unfit]).toEqual([args, undefined])
  })

  const ofFlux = { architecture: 'flux' }
  const ofWan = { kind: 'video', architecture: 'wan' } as const
  const flux = entry('/m/model.safetensors', ofFlux)
  const wan = entry('/m/model.safetensors', ofWan)
  it.each<[string, ModelEntry, ModelHeader | undefined, string]>([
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
      tensors({ 'transformer_blocks.0.x': [1] }, 'qwen_image'),
      'Qwen-Image-Edit 2511 以外的版本',
    ],
    [
      'a Qwen-Image GGUF file the library knows nothing of',
      entry('/m/x.gguf', ofNoKind),
      tensors({ 'txt_norm.weight': [3584] }, 'qwen_image'),
      'Qwen-Image 和较早的 Qwen-Image-Edit',
    ],
    [
      'a Z-Image GGUF file whose header names no family',
      entry('/m/x.gguf', { format: 'gguf' }),
      tensors({ 'noise_refiner.0.attention.qkv.weight': [3840] }),
      'Z-Image、Lumina 2、OmniGen2 一类模型',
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
      tensors({ 'input_blocks.0.0.weight': [320] }, 'sdxl'),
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
    ['FLUX.2 dev, which its header names flux', entry('/m/x.gguf', ofNoKind), flux2(15360, 'flux'), 'FLUX.2 dev'],
    [
      'the model klein 4B was distilled from, by its name',
      entry('/m/flux-2-klein-base-4b.safetensors', { architecture: 'flux2' }),
      flux2(7680),
      'FLUX.2 klein Base',
    ],
    [
      'the model klein 4B was distilled from, by its title',
      entry('/m/x.safetensors', { architecture: 'flux2' }),
      flux2(7680, undefined, { 'modelspec.title': 'FLUX.2 [klein] 4B Base' }),
      'FLUX.2 klein Base',
    ],
    [
      'the model klein 4B was distilled from, by its address',
      entry('/m/x.gguf', { ...ofNoKind, source: { url: 'https://example.com/FLUX.2-klein-base-4B-GGUF/resolve/main/x.gguf' } }),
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
  ])('lists %s as unfit, and does not run it', (_, model, header, what) => {
    const found = choicesFrom([model, ...PARTS], new Map(header ? [[model.path, header]] : []))
    const unfit = `stable-diffusion.cpp 不能运行 ${what}`
    expect(found.models[0]).toMatchObject({ capabilities: [], unfit })
    expect(found.runs.get(model.path)).toMatchObject({ unfit, args: [expect.any(String), model.path] })
  })
})
