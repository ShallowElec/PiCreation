import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { classifyFile } from './classify'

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
    expect(await classifyFile(await safetensors('m.safetensors', names))).toEqual({
      kind,
      ...(architecture ? { architecture } : {}),
      format: 'safetensors',
    })
  })

  it('takes the family a LoRA’s metadata names over what its tensors suggest', async () => {
    const file = await safetensors('m.safetensors', ['lora_unet_x.lora_down.weight'], { ss_base_model_version: 'sdxl_base_v1-0' })
    expect(await classifyFile(file)).toMatchObject({ kind: 'lora', architecture: 'sdxl' })
  })

  it('lets a plugin’s rule name what the app’s table does not know', async () => {
    const file = await safetensors('m.safetensors', ['moss.blocks.0.attn.weight'])
    expect(await classifyFile(file, [{ kind: 'model', architecture: 'moss-image', tensors: ['moss.blocks'] }])).toMatchObject({
      kind: 'model',
      architecture: 'moss-image',
    })
  })

  it('marks a GGUF or pickled file by the tool folder it is in, and as other elsewhere, without opening it', async () => {
    await mkdir(join(dir, 'ComfyUI/models/loras'), { recursive: true })
    await writeFile(join(dir, 'ComfyUI/models/loras/style.ckpt'), 'not read')
    await writeFile(join(dir, 'flux-q4.gguf'), 'not read')
    expect(await classifyFile(join(dir, 'ComfyUI/models/loras/style.ckpt'))).toEqual({ kind: 'lora', format: 'ckpt' })
    expect(await classifyFile(join(dir, 'flux-q4.gguf'))).toEqual({ kind: 'other', format: 'gguf' })
  })

  it('ignores files that are not model files', async () => {
    await writeFile(join(dir, 'readme.txt'), 'hello')
    expect(await classifyFile(join(dir, 'readme.txt'))).toBeNull()
  })
})
