import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Manifest, ModelFamily } from '@picreation/plugin-api'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { classifyFile, classifyFolder, familyOrder } from './classify'
import { runsOnWorker } from './pluginManager'
import { discoverPlugins } from './plugins'
import { gguf } from './testing'
import { folderKinds } from './toolFolders'

const builtIn = (folder: string) =>
  (JSON.parse(readFileSync(new URL(`../../../plugins/${folder}/manifest.json`, import.meta.url), 'utf8')) as Manifest).contributes ?? {}

// The families and the folders of a kind the built-in plugins contribute, as the library has them with those turned on.
const BASIC = familyOrder(builtIn('models-basic').modelFamilies ?? [])
/** The built-in plugins, in the order the kernel finds them. */
const FOUND = (await discoverPlugins([fileURLToPath(new URL('../../../plugins', import.meta.url))])).plugins
/** The families of every built-in plugin, in the order the kernel finds the plugins. */
const BUILT_IN: ModelFamily[] = FOUND.flatMap((p) => p.manifest.contributes?.modelFamilies ?? [])
const FOLDERS = folderKinds(builtIn('models-basic').toolFolders ?? [])
const NONE = new Map()

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-classify-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

/** A safetensors file of one-byte tensors with these names; the header is what the classifier reads. */
async function safetensors(path: string, names: string[], metadata: Record<string, string> = {}): Promise<string> {
  const tensors = Object.fromEntries(names.map((n, i) => [n, { dtype: 'U8', shape: [1], data_offsets: [i, i + 1] }]))
  const header = Buffer.from(JSON.stringify({ __metadata__: metadata, ...tensors }))
  const length = Buffer.alloc(8)
  length.writeBigUInt64LE(BigInt(header.length))
  const file = join(dir, path)
  await mkdir(join(file, '..'), { recursive: true })
  await writeFile(file, Buffer.concat([length, header, Buffer.alloc(names.length)]))
  return file
}

/** A diffusers folder whose model_index.json names `pipeline`. */
async function diffusers(pipeline: string): Promise<string> {
  const folder = join(dir, pipeline)
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, 'model_index.json'), JSON.stringify({ _class_name: pipeline, _diffusers_version: '0.36.0' }))
  return folder
}

/** Files of the families the built-in plugins contribute, and of the kinds the classifier tells by itself, by tensor names. */
const FILES: [string, string[], string, string | undefined][] = [
  ['an SD1.5 checkpoint', ['model.diffusion_model.input_blocks.0.0.weight', 'cond_stage_model.transformer.text_model.x'], 'model', 'sd1'],
  ['an SDXL checkpoint', ['model.diffusion_model.input_blocks.0.0.weight', 'model.diffusion_model.label_emb.0.0.weight'], 'model', 'sdxl'],
  ['an SD3 model', ['model.diffusion_model.joint_blocks.0.context_block.attn.qkv.weight'], 'model', 'sd3'],
  ['a Flux model', ['double_blocks.0.img_attn.qkv.weight', 'single_blocks.0.linear1.weight'], 'model', 'flux'],
  [
    'a Flux.2 model, which shares the names of Flux blocks',
    ['double_blocks.0.img_attn.qkv.weight', 'double_stream_modulation_img.lin.weight', 'single_blocks.0.linear1.weight'],
    'model',
    'flux2',
  ],
  ['a Wan video model', ['patch_embedding.weight', 'text_embedding.0.weight', 'blocks.0.cross_attn.k.weight'], 'video', 'wan'],
  [
    'a HunyuanVideo model',
    ['double_blocks.0.img_attn_qkv.weight', 'txt_in.individual_token_refiner.blocks.0.norm1.weight'],
    'video',
    'hunyuan-video',
  ],
  ['an LTX video model', ['patchify_proj.weight', 'adaln_single.emb.timestep_embedder.linear_1.weight'], 'video', 'ltx'],
  [
    'an LTX-2 model',
    [
      'model.diffusion_model.patchify_proj.weight',
      'model.diffusion_model.adaln_single.emb.timestep_embedder.linear_1.weight',
      'model.diffusion_model.audio_patchify_proj.weight',
      'model.diffusion_model.audio_adaln_single.emb.timestep_embedder.linear_1.weight',
    ],
    'video',
    'ltx2',
  ],
  [
    'a HunyuanVideo 1.5 model',
    [
      'double_blocks.0.img_attn_qkv.weight',
      'txt_in.individual_token_refiner.blocks.0.norm1.weight',
      'byt5_in.fc1.weight',
      'cond_type_embedding.weight',
    ],
    'video',
    'hunyuan-video-1.5',
  ],
  ['an SDXL LoRA', ['lora_te2_text_model_encoder_layers_0_mlp_fc1.lora_down.weight'], 'lora', 'sdxl'],
  ['a Flux LoRA', ['lora_unet_double_blocks_0_img_attn_qkv.lora_up.weight'], 'lora', 'flux'],
  ['a LyCORIS LoHa', ['lora_unet_input_blocks_1_1_proj_in.hada_w1_a'], 'lora', 'sd1'],
  ['a ControlNet', ['control_model.input_hint_block.0.weight', 'control_model.input_blocks.0.0.weight'], 'control', 'sd1'],
  ['an SDXL embedding', ['clip_l', 'clip_g'], 'embedding', 'sdxl'],
  [
    'an SD 2 checkpoint',
    ['model.diffusion_model.input_blocks.0.0.weight', 'cond_stage_model.model.transformer.resblocks.0.attn.in_proj_weight'],
    'model',
    'sd2',
  ],
  [
    'a Qwen-Image model',
    ['transformer_blocks.0.img_mlp.net.0.proj.weight', 'transformer_blocks.0.txt_mlp.net.0.proj.weight'],
    'model',
    'qwen-image',
  ],
  ['an upscaler', ['conv_first.weight', 'RRDB_trunk.0.RDB1.conv1.weight'], 'upscaler', undefined],
  ['a VAE', ['decoder.conv_in.weight', 'encoder.conv_in.weight'], 'vae', undefined],
  ['a CLIP text encoder', ['text_model.encoder.layers.0.mlp.fc1.weight'], 'text-encoder', 'clip'],
  ['a T5 text encoder', ['encoder.block.0.layer.0.SelfAttention.q.weight'], 'text-encoder', 't5'],
  ['something else', ['some.weight'], 'other', undefined],
]

/** Diffusers folders' pipelines, and the families the built-in plugins tell them as. */
const PIPELINES: [string, string, string][] = [
  ['CogVideoXPipeline', 'video', 'cogvideox'],
  ['CogVideoXImageToVideoPipeline', 'video', 'cogvideox'],
  ['LTX2Pipeline', 'video', 'ltx2'],
  ['LTXPipeline', 'video', 'ltx'],
  ['LTXConditionPipeline', 'video', 'ltx'],
  ['HunyuanVideo15Pipeline', 'video', 'hunyuan-video-1.5'],
  ['HunyuanVideo15ImageToVideoPipeline', 'video', 'hunyuan-video-1.5'],
  ['HunyuanVideoPipeline', 'video', 'hunyuan-video'],
  ['HunyuanVideoImageToVideoPipeline', 'video', 'hunyuan-video'],
  ['StableDiffusionXLPipeline', 'model', 'sdxl'],
  ['StableDiffusion3Pipeline', 'model', 'sd3'],
  ['StableDiffusionPipeline', 'model', 'sd1'],
  ['FluxPipeline', 'model', 'flux'],
  ['WanPipeline', 'video', 'wan'],
  ['QwenImagePipeline', 'model', 'qwen-image'],
  ['QwenImageEditPipeline', 'model', 'qwen-image-edit'],
]

describe('classifyFile', () => {
  it.each(FILES)('tells %s by its tensor names', async (_, names, kind, architecture) => {
    // Which parts a model's file holds is a test of its own.
    const { lacks: _parts, ...found } = (await classifyFile(await safetensors('m.safetensors', names), [], familyOrder(BUILT_IN), NONE))!
    expect(found).toEqual({
      kind,
      ...(architecture ? { architecture } : {}),
      format: 'safetensors',
      whole: true,
    })
  })

  it('tells an SD 1.5 checkpoint from its own VAE by the families of the built-in plugins a worker runs', async () => {
    const families = FOUND.filter((p) => runsOnWorker(p.manifest)).flatMap((p) => p.manifest.contributes?.modelFamilies ?? [])
    const file = await safetensors('v1-5-pruned-emaonly.safetensors', [
      'model.diffusion_model.input_blocks.0.0.weight',
      'first_stage_model.decoder.conv_in.weight',
      'cond_stage_model.transformer.text_model.embeddings.token_embedding.weight',
    ])
    expect(await classifyFile(file, [], familyOrder(families), NONE)).toEqual({
      kind: 'model',
      architecture: 'sd1',
      format: 'safetensors',
      whole: true,
    })
  })

  it('takes the family a LoRA’s metadata names over what its tensors suggest', async () => {
    const file = await safetensors('m.safetensors', ['lora_unet_input_blocks_1.lora_down.weight'], {
      ss_base_model_version: 'sdxl_base_v1-0',
    })
    expect(await classifyFile(file, [], BASIC, NONE)).toMatchObject({ kind: 'lora', architecture: 'sdxl' })
  })

  it.each(['flux-2-klein-4b', 'flux.2-dev', 'flux2'])('takes a model whose metadata calls it %s for Flux.2, not Flux', async (said) => {
    const file = await safetensors('m.safetensors', ['double_blocks.0.img_attn.qkv.weight'], { 'modelspec.architecture': said })
    expect(await classifyFile(file, [], familyOrder(BUILT_IN), NONE)).toMatchObject({ architecture: 'flux2' })
  })

  it('lets a plugin’s rule name what no family knows', async () => {
    const file = await safetensors('m.safetensors', ['moss.blocks.0.attn.weight'])
    expect(await classifyFile(file, [{ kind: 'model', architecture: 'moss-image', tensors: ['moss.blocks'] }], BASIC, NONE)).toMatchObject({
      kind: 'model',
      architecture: 'moss-image',
    })
  })

  it('keeps the architecture a plugin’s rule of kind other names', async () => {
    const file = await safetensors('ComfyUI/models/checkpoints/m.safetensors', ['matte.encoder.0.weight'])
    expect(await classifyFile(file, [{ kind: 'other', architecture: 'matte', tensors: ['matte.encoder'] }], BASIC, FOLDERS)).toEqual({
      kind: 'other',
      architecture: 'matte',
      format: 'safetensors',
      whole: true,
    })
  })

  it('marks a GGUF or pickled file by the tool folder a plugin names that it is in, and as other elsewhere, not by what it holds', async () => {
    await mkdir(join(dir, 'ComfyUI/models/loras'), { recursive: true })
    await mkdir(join(dir, 'webui/models/Lora'), { recursive: true })
    await writeFile(join(dir, 'ComfyUI/models/loras/style.ckpt'), 'not read')
    await writeFile(join(dir, 'webui/models/Lora/grain.pt'), 'not read')
    await writeFile(join(dir, 'flux-q4.gguf'), gguf({ 'general.architecture': 'flux' }, { 'double_blocks.0.img_attn.qkv.weight': [1] }))
    expect(await classifyFile(join(dir, 'ComfyUI/models/loras/style.ckpt'), [], BASIC, FOLDERS)).toEqual({ kind: 'lora', format: 'ckpt' })
    expect(await classifyFile(join(dir, 'webui/models/Lora/grain.pt'), [], BASIC, FOLDERS)).toEqual({ kind: 'lora', format: 'ckpt' })
    expect(await classifyFile(join(dir, 'ComfyUI/models/loras/style.ckpt'), [], BASIC, NONE)).toEqual({ kind: 'other', format: 'ckpt' })
    expect(await classifyFile(join(dir, 'flux-q4.gguf'), [], BASIC, FOLDERS)).toEqual({ kind: 'other', format: 'gguf', whole: true })
  })

  it('ignores files that are not model files', async () => {
    await writeFile(join(dir, 'readme.txt'), 'hello')
    expect(await classifyFile(join(dir, 'readme.txt'), [], BASIC, FOLDERS)).toBeNull()
  })

  it.each([
    [
      'a checkpoint whose metadata names SDXL',
      ['model.diffusion_model.input_blocks.0.0.weight'],
      { ss_base_model_version: 'sdxl_base_v1-0' },
    ],
    ['an SDXL embedding', ['clip_l', 'clip_g'], {}],
  ])('names nothing of a family for %s when no plugin contributes families', async (_, names, metadata) => {
    const file = await safetensors('m.safetensors', names, metadata)
    expect(await classifyFile(file, [], [], NONE)).toEqual({ kind: 'other', format: 'safetensors', whole: true })
  })

  it('tells an embedding by the tensor names a contributed family gives its embeddings', async () => {
    const families = familyOrder([{ id: 'mochi', name: 'Mochi', kind: 'video', embeddingTensors: ['t5xxl'] }])
    expect(await classifyFile(await safetensors('m.safetensors', ['t5xxl']), [], families, NONE)).toEqual({
      kind: 'embedding',
      architecture: 'mochi',
      format: 'safetensors',
      whole: true,
    })
  })

  it.each([
    ['its metadata', ['x.weight'], { 'modelspec.architecture': 'mochi-preview' }],
    ['one of its signatures', ['joint.y.weight'], {}],
  ])('tells a contributed family by %s', async (_, names, metadata) => {
    const families = familyOrder([
      { id: 'mochi', name: 'Mochi', kind: 'video', metadata: ['mochi'], signature: [['asym.x'], ['joint.y']], usualParts: true },
    ])
    const found = await classifyFile(await safetensors('m.safetensors', names, metadata), [], families, NONE)
    expect(found).toEqual({ kind: 'video', architecture: 'mochi', format: 'safetensors', whole: true, lacks: ['vae', 'text-encoder'] })
  })
})

describe('familyOrder', () => {
  const family = (id: string, before?: string) => ({ id, name: id, kind: 'image' as const, ...(before ? { before } : {}) })

  it('puts a family before one listed after it, and the rest in the order listed', () => {
    const order = familyOrder([family('a', 'c'), family('b'), family('c')]).map((f) => f.id)
    expect(order.slice(-3)).toEqual(['b', 'a', 'c'])
  })

  it('keeps a chain of befores in order whatever order its families are listed in', () => {
    const order = familyOrder([family('newest', 'newer'), family('newer', 'old'), family('other'), family('old')]).map((f) => f.id)
    expect(order).toEqual(['other', 'newest', 'newer', 'old'])
  })

  it('leaves no file of the fixtures to two built-in families unless one names the other as before', async () => {
    const byId = new Map(BUILT_IN.map((f) => [f.id, f]))
    const first = (a: string, b: string) => {
      for (let id = byId.get(a)?.before; id !== undefined; id = byId.get(id)?.before) if (id === b) return true
      return false
    }
    const undecided: string[] = []
    const claims = async (what: string, tells: (family: ModelFamily) => Promise<boolean>) => {
      const claimants: string[] = []
      for (const family of BUILT_IN) if (await tells(family)) claimants.push(family.id)
      for (const a of claimants)
        for (const b of claimants) if (a < b && !first(a, b) && !first(b, a)) undecided.push(`${what}: ${a} or ${b}`)
    }
    for (const [what, names] of FILES) {
      const file = await safetensors(`${what}.safetensors`, names)
      await claims(what, async (f) => (await classifyFile(file, [], familyOrder([f]), NONE))?.architecture === f.id)
    }
    for (const [pipeline] of PIPELINES) {
      const folder = await diffusers(pipeline)
      await claims(pipeline, async (f) => (await classifyFolder(folder, ['model_index.json'], [], familyOrder([f])))?.architecture === f.id)
    }
    expect(undecided).toEqual([])
  })
})

describe('classifyFolder', () => {
  it.each(PIPELINES)('tells a diffusers folder of %s by its pipeline', async (pipeline, kind, architecture) => {
    const { lacks: _parts, ...found } = (await classifyFolder(await diffusers(pipeline), ['model_index.json'], [], familyOrder(BUILT_IN)))!
    expect(found).toEqual({ kind, architecture })
  })

  it('reads a model_index.json no further than its first 64 KiB', async () => {
    const folder = join(dir, 'huge')
    await mkdir(folder)
    await writeFile(join(folder, 'model_index.json'), `{${' '.repeat(64 * 2 ** 10)}"_class_name": "StableDiffusionXLPipeline"}`)
    expect(await classifyFolder(folder, ['model_index.json', 'vae', 'text_encoder'], [], BASIC)).toEqual({ kind: 'model' })
  })

  it('tries a family after those listed before it, or just before the family it names', async () => {
    const families = familyOrder([
      ...(builtIn('models-basic').modelFamilies ?? []),
      { id: 'flux-fill', name: 'Flux Fill', kind: 'image', diffusersClass: 'FluxFill' },
      { id: 'wan-vace', name: 'Wan VACE', kind: 'video', diffusersClass: 'WanVACE', before: 'wan' },
    ])
    const parts = ['model_index.json', 'vae', 'text_encoder', 'text_encoder_2']
    expect(await classifyFolder(await diffusers('FluxFillPipeline'), parts, [], families)).toEqual({
      kind: 'model',
      architecture: 'flux',
    })
    expect(await classifyFolder(await diffusers('WanVACEPipeline'), parts, [], families)).toEqual({
      kind: 'video',
      architecture: 'wan-vace',
    })
  })

  it('says nothing of what a model of a family lacks when the family does not keep its parts where SD does', async () => {
    const families = familyOrder([{ id: 'moss', name: 'MOSS', kind: 'image', diffusersClass: 'Moss', signature: ['moss_blocks'] }])
    const file = await safetensors('moss.safetensors', ['moss_blocks.0.weight'])
    expect(await classifyFile(file, [], families, NONE)).toEqual({
      kind: 'model',
      architecture: 'moss',
      format: 'safetensors',
      whole: true,
    })
    expect(await classifyFolder(await diffusers('MossPipeline'), ['model_index.json'], [], families)).toEqual({
      kind: 'model',
      architecture: 'moss',
    })
  })
})
