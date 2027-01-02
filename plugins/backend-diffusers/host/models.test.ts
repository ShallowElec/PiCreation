import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { classifyModel } from '@picreation/kernel/testing'
import { readManifest, type ModelEntry, type ModelFamily } from '@picreation/plugin-api'
import { choicesFrom, RULES } from './models.ts'
import { videoRow } from './video.ts'

const entry = (rest: Partial<ModelEntry>): ModelEntry => ({
  id: 'path:/m',
  path: '/m',
  copies: [],
  kind: 'model',
  format: 'safetensors',
  size: 2 ** 31,
  modified: 1,
  downloaded: false,
  source: {},
  card: { name: 'm' },
  ...rest,
})

it('identifies the Stable Diffusion starter families before download', async () => {
  const parsed = readManifest(JSON.parse(await readFile(new URL('../manifest.json', import.meta.url), 'utf8')))
  if (!parsed.ok) throw new Error(parsed.reason)
  const plans = parsed.manifest.contributes?.starterPlans ?? []
  expect(Object.fromEntries(plans.map((p) => [p.id, p.family]))).toMatchObject({ 'sdxl-turbo': 'sdxl', sd15: 'sd1', sdxl: 'sdxl' })
})

describe('the models the server can load', () => {
  it.each<[string, Partial<ModelEntry>, boolean]>([
    ['an SD 1.5 checkpoint file', { architecture: 'sd1' }, true],
    ['an SDXL diffusers folder', { architecture: 'sdxl', format: 'folder' }, true],
    ['a Flux diffusers folder', { architecture: 'flux', format: 'folder' }, true],
    ['a Flux transformer file', { architecture: 'flux' }, false],
    ['an SD 3 transformer file', { architecture: 'sd3' }, false],
    ['a pickled SD 1.5 checkpoint', { architecture: 'sd1', format: 'ckpt' }, false],
    ['a GGUF SDXL model', { architecture: 'sdxl', format: 'gguf' }, false],
    ['a MOSS-Image model', { architecture: 'moss-image' }, false],
    ['a model of no known family', {}, false],
  ])('offers %s: %s', (_, rest, offered) => {
    expect(choicesFrom([entry(rest)]).models.length).toBe(offered ? 1 : 0)
  })

  it.each<[string, Partial<ModelEntry>, boolean]>([
    ['an SDXL LoRA file', { architecture: 'sdxl', kind: 'lora' }, true],
    ['a LoRA of no known family', { kind: 'lora' }, false],
    ['a MOSS-Image LoRA', { architecture: 'moss-image', kind: 'lora' }, false],
    ['a Qwen-Image LoRA, for Qwen-Image-Edit', { architecture: 'qwen-image', kind: 'lora' }, true],
  ])('offers %s as a LoRA: %s', (_, rest, offered) => {
    expect(choicesFrom([entry(rest)]).loras.length).toBe(offered ? 1 : 0)
  })

  it.each<[string, Partial<ModelEntry>, string[]]>([
    ['BiRefNet weights', { kind: 'other', architecture: 'birefnet' }, ['remove-background']],
    ['SAM 2.1 weights', { kind: 'other', architecture: 'sam2' }, ['segment']],
    ['a Qwen-Image-Edit diffusers folder', { architecture: 'qwen-image-edit', format: 'folder' }, ['instruct-edit']],
    ['a Qwen-Image-Edit transformer file', { architecture: 'qwen-image-edit' }, []],
    ['pickled BiRefNet weights', { kind: 'other', architecture: 'birefnet', format: 'ckpt' }, []],
    ['an SDXL checkpoint, which draws as the catalog says', { architecture: 'sdxl' }, []],
  ])('a task is offered only when its weights are in the library: %s', (_, rest, tasks) => {
    expect(choicesFrom([entry(rest)]).models.flatMap((m) => m.capabilities ?? [])).toEqual(tasks)
  })

  // Some of the names of the weights Hugging Face publishes: those the rules look for, and those like other kinds'.
  it.each([
    [
      'BiRefNet',
      ['bb.patch_embed.proj.weight', 'bb.layers.0.blocks.0.attn.qkv.weight', 'squeeze_module.0.dec_att.aspp1.atrous_conv.weight'],
      ['decoder.decoder_block4.conv_in.weight', 'decoder.gdt_convs_attn_4.0.weight', 'decoder.conv_out1.0.weight'],
      'remove-background',
    ],
    [
      'SAM 2.1',
      ['vision_encoder.backbone.patch_embed.projection.weight', 'vision_encoder.neck.convs.0.weight', 'prompt_encoder.point_embed.weight'],
      ['mask_decoder.iou_token.weight', 'memory_encoder.projection.weight', 'memory_attention.layers.0.cross_attn_image.k_proj.weight'],
      'segment',
    ],
  ])('the library tells %s weights by their tensors, and the catalog then offers its task', async (_, some, more, task) => {
    const dir = await mkdtemp(join(tmpdir(), 'picreation-diffusers-'))
    try {
      const names = [...some, ...more]
      const header = Buffer.from(
        JSON.stringify(Object.fromEntries(names.map((n, i) => [n, { dtype: 'U8', shape: [1], data_offsets: [i, i + 1] }]))),
      )
      const length = Buffer.alloc(8)
      length.writeBigUInt64LE(BigInt(header.length))
      const path = join(dir, 'model.safetensors')
      await writeFile(path, Buffer.concat([length, header, Buffer.alloc(names.length)]))
      const manifest = JSON.parse(await readFile(new URL('../manifest.json', import.meta.url), 'utf8')) as {
        contributes: { modelFamilies: ModelFamily[] }
      }
      const found = await classifyModel(path, RULES, manifest.contributes.modelFamilies)
      const models = choicesFrom([entry({ path, ...found })]).models
      expect(models.flatMap((m) => m.capabilities ?? [])).toEqual([task])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('names the file and family of each model and LoRA, so the app can tell their hashes', () => {
    const found = choicesFrom([entry({ architecture: 'sdxl' }), entry({ path: '/l', architecture: 'sd1', kind: 'lora' })])
    expect([...found.models, ...found.loras].map((c) => [c.file, c.family])).toEqual([
      ['/m', 'sdxl'],
      ['/l', 'sd1'],
    ])
  })

  it('names a model by its card and says its family and size', () => {
    const [model] = choicesFrom([entry({ architecture: 'sdxl', card: { name: 'SDXL Turbo' } })], undefined, () => 'SDXL').models
    expect(model).toMatchObject({ id: '/m', name: 'SDXL Turbo', note: 'SDXL · 2.0 GB' })
  })

  it('says what memory Qwen-Image-Edit needs, which is more than a graphics card holds', () => {
    const [model] = choicesFrom([entry({ architecture: 'qwen-image-edit', format: 'folder', size: 54 * 2 ** 30 })]).models
    expect(model!.note).toBe('qwen-image-edit · 54.0 GB · 需约 56 GB 内存；空闲显存不到 41 GB 时逐层运行，很慢')
  })

  describe('video folders', () => {
    const wan = videoRow({ index: { _class_name: 'WanPipeline' }, transformer: { num_attention_heads: 12 } })
    const folder = (rest: Partial<ModelEntry> = {}) => entry({ kind: 'video', format: 'folder', architecture: 'wan', ...rest })

    it('offers a Wan 2.1 folder as a video model with its frame rate and sizes, saying it loads in parts when short of memory', () => {
      const [model] = choicesFrom([folder()], new Map([['/m', wan]])).models
      expect(model).toEqual({
        id: '/m',
        name: 'm',
        tiers: ['standard'],
        note: 'Wan 2.1 · 2.0 GB · 显存不足时自动分批加载',
        capabilities: ['text-to-video'],
        limits: {
          sizes: [
            { width: 832, height: 480 },
            { width: 480, height: 832 },
          ],
          fps: [16],
          durations: [1, 2, 3, 4, 5],
        },
        file: '/m',
        family: 'wan',
      })
    })

    it('does not promise that loading in parts runs HunyuanVideo 1.5 on a small card', () => {
      const hunyuan = videoRow({ index: { _class_name: 'HunyuanVideo15Pipeline' }, transformer: { target_size: 640 } })
      const [model] = choicesFrom([folder({ architecture: 'hunyuan_video15' })], new Map([['/m', hunyuan]])).models
      expect(model!.note).toBe('HunyuanVideo 1.5 · 2.0 GB · 所需显存随尺寸和时长迅速增加，分批加载也无法让小显存显卡运行')
    })

    it.each([
      ['starts a HunyuanVideo 1.5 folder at the guidance its guider states', { guider: { guidance_scale: 1 } }, { cfg: 1 }],
      [
        'starts one distilled for few steps at the 12 it is made for',
        { transformer: { use_meanflow: true }, guider: { guidance_scale: 1 } },
        { steps: 12, cfg: 1 },
      ],
      ['leaves one that states nothing to its family', { transformer: { use_meanflow: false } }, {}],
    ])('%s', (_, config, samplingDefaults) => {
      const row = videoRow({ index: { _class_name: 'HunyuanVideo15Pipeline' }, ...config })
      const [model] = choicesFrom([folder({ architecture: 'hunyuan_video15' })], new Map([['/m', row]])).models
      expect(model!.samplingDefaults).toEqual(samplingDefaults)
    })

    it.each<[string, ModelEntry, ReturnType<typeof videoRow> | undefined]>([
      ['whose configs are not read yet', folder(), undefined],
      ['whose pipeline is not one the server runs', folder(), null],
      ['as a single file', folder({ format: 'safetensors' }), wan],
    ])('offers no video model %s', (_, m, row) => {
      const videos = row === undefined ? new Map() : new Map([['/m', row]])
      expect(choicesFrom([m], videos).models).toEqual([])
    })
  })
})
