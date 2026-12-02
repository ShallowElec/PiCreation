import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Manifest } from '@picreation/plugin-api'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { classifyFile, classifyFolder, familyOrder } from './classify'
import { folderKinds } from './toolFolders'

const builtIn = (folder: string) =>
  (JSON.parse(readFileSync(new URL(`../../../plugins/${folder}/manifest.json`, import.meta.url), 'utf8')) as Manifest).contributes ?? {}

// The families and the folders of a kind the built-in plugins contribute, as the library has them with those turned on.
const BASIC = familyOrder(builtIn('models-basic').modelFamilies ?? [])
const FOLDERS = folderKinds([...(builtIn('backend-comfyui').toolFolders ?? []), ...(builtIn('backend-a1111').toolFolders ?? [])])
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

describe('classifyFile', () => {
  it.each([
    ['an SD1.5 checkpoint', ['model.diffusion_model.input_blocks.0.0.weight', 'cond_stage_model.transformer.text_model.x'], 'model', 'sd1'],
    [
      'an SDXL checkpoint',
      ['model.diffusion_model.input_blocks.0.0.weight', 'model.diffusion_model.label_emb.0.0.weight'],
      'model',
      'sdxl',
    ],
    ['an SD3 model', ['model.diffusion_model.joint_blocks.0.context_block.attn.qkv.weight'], 'model', 'sd3'],
    ['a Flux model', ['double_blocks.0.img_attn.qkv.weight', 'single_blocks.0.linear1.weight'], 'model', 'flux'],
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
    ['an upscaler', ['conv_first.weight', 'RRDB_trunk.0.RDB1.conv1.weight'], 'upscaler', undefined],
    ['a VAE', ['decoder.conv_in.weight', 'encoder.conv_in.weight'], 'vae', undefined],
    ['a CLIP text encoder', ['text_model.encoder.layers.0.mlp.fc1.weight'], 'text-encoder', 'clip'],
    ['a T5 text encoder', ['encoder.block.0.layer.0.SelfAttention.q.weight'], 'text-encoder', 't5'],
    ['something else', ['some.weight'], 'other', undefined],
  ])('tells %s by its tensor names', async (_, names, kind, architecture) => {
    // Which parts a model's file holds is a test of its own.
    const { lacks: _parts, ...found } = (await classifyFile(await safetensors('m.safetensors', names), [], BASIC, NONE))!
    expect(found).toEqual({
      kind,
      ...(architecture ? { architecture } : {}),
      format: 'safetensors',
    })
  })

  it('takes the family a LoRA’s metadata names over what its tensors suggest', async () => {
    const file = await safetensors('m.safetensors', ['lora_unet_input_blocks_1.lora_down.weight'], {
      ss_base_model_version: 'sdxl_base_v1-0',
    })
    expect(await classifyFile(file, [], BASIC, NONE)).toMatchObject({ kind: 'lora', architecture: 'sdxl' })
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
    })
  })

  it('marks a GGUF or pickled file by the tool folder a plugin names that it is in, and as other elsewhere, without opening it', async () => {
    await mkdir(join(dir, 'ComfyUI/models/loras'), { recursive: true })
    await mkdir(join(dir, 'webui/models/Lora'), { recursive: true })
    await writeFile(join(dir, 'ComfyUI/models/loras/style.ckpt'), 'not read')
    await writeFile(join(dir, 'webui/models/Lora/grain.pt'), 'not read')
    await writeFile(join(dir, 'flux-q4.gguf'), 'not read')
    expect(await classifyFile(join(dir, 'ComfyUI/models/loras/style.ckpt'), [], BASIC, FOLDERS)).toEqual({ kind: 'lora', format: 'ckpt' })
    expect(await classifyFile(join(dir, 'webui/models/Lora/grain.pt'), [], BASIC, FOLDERS)).toEqual({ kind: 'lora', format: 'ckpt' })
    expect(await classifyFile(join(dir, 'ComfyUI/models/loras/style.ckpt'), [], BASIC, NONE)).toEqual({ kind: 'other', format: 'ckpt' })
    expect(await classifyFile(join(dir, 'flux-q4.gguf'), [], BASIC, FOLDERS)).toEqual({ kind: 'other', format: 'gguf' })
  })

  it('ignores files that are not model files', async () => {
    await writeFile(join(dir, 'readme.txt'), 'hello')
    expect(await classifyFile(join(dir, 'readme.txt'), [], BASIC, FOLDERS)).toBeNull()
  })

  it('names nothing of a family when no plugin contributes families', async () => {
    const file = await safetensors('m.safetensors', ['model.diffusion_model.input_blocks.0.0.weight'], {
      ss_base_model_version: 'sdxl_base_v1-0',
    })
    expect(await classifyFile(file, [], [], NONE)).toEqual({ kind: 'other', format: 'safetensors' })
  })

  it.each([
    ['its metadata', ['x.weight'], { 'modelspec.architecture': 'mochi-preview' }],
    ['one of its signatures', ['joint.y.weight'], {}],
  ])('tells a contributed family by %s', async (_, names, metadata) => {
    const families = familyOrder([
      { id: 'mochi', name: 'Mochi', kind: 'video', metadata: ['mochi'], signature: [['asym.x'], ['joint.y']], usualParts: true },
    ])
    const found = await classifyFile(await safetensors('m.safetensors', names, metadata), [], families, NONE)
    expect(found).toEqual({ kind: 'video', architecture: 'mochi', format: 'safetensors', lacks: ['vae', 'text-encoder'] })
  })
})

describe('familyOrder', () => {
  it('puts a family before one listed after it, and the rest in the order listed', () => {
    const family = (id: string, before?: string) => ({ id, name: id, kind: 'image' as const, ...(before ? { before } : {}) })
    const order = familyOrder([family('a', 'c'), family('b'), family('c')]).map((f) => f.id)
    expect(order.slice(-3)).toEqual(['b', 'a', 'c'])
  })
})

describe('classifyFolder', () => {
  /** A diffusers folder whose model_index.json names `pipeline`. */
  async function diffusers(pipeline: string): Promise<string> {
    const folder = join(dir, pipeline)
    await mkdir(folder)
    await writeFile(join(folder, 'model_index.json'), JSON.stringify({ _class_name: pipeline, _diffusers_version: '0.36.0' }))
    return folder
  }

  it.each([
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
    ['StableDiffusionPipeline', 'model', 'sd1'],
  ])('tells a diffusers folder of %s by its pipeline', async (pipeline, kind, architecture) => {
    const { lacks: _parts, ...found } = (await classifyFolder(await diffusers(pipeline), ['model_index.json'], [], BASIC))!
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
    expect(await classifyFile(file, [], families, NONE)).toEqual({ kind: 'model', architecture: 'moss', format: 'safetensors' })
    expect(await classifyFolder(await diffusers('MossPipeline'), ['model_index.json'], [], families)).toEqual({
      kind: 'model',
      architecture: 'moss',
    })
  })
})
