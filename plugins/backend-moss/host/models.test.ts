import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ModelEntry } from '@picreation/plugin-api'
import { choicesFrom, fromLibrary, tiersFor, type Inspected } from './models.ts'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-models-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

/** A library entry; only what `fromLibrary` reads matters. */
const entry = (path: string, rest: Partial<ModelEntry>): ModelEntry => ({
  id: `path:${path}`,
  path,
  copies: [],
  kind: 'other',
  format: 'safetensors',
  size: 1,
  modified: 1,
  downloaded: false,
  source: {},
  card: { name: path },
  ...rest,
})

describe('fromLibrary', () => {
  it('takes MOSS bundles and the weight files of no other family from the library, whichever folder they are in', async () => {
    for (const part of ['transformer', 'text_encoder', 'tokenizer', 'vae'])
      await mkdir(join(dir, 'MOSS-Image/sft', part), { recursive: true })
    await writeFile(join(dir, 'MOSS-Image/sft/transformer/model.safetensors'), '')
    const found = await fromLibrary([
      entry(join(dir, 'MOSS-Image/sft'), { format: 'folder', kind: 'model', architecture: 'moss-image' }),
      entry('/comfy/loras/film.safetensors', { kind: 'lora' }),
      entry('/comfy/loras/sdxl-style.safetensors', { kind: 'lora', architecture: 'sdxl' }),
      entry('/comfy/vae/flux2-vae.safetensors', { kind: 'vae', architecture: 'flux' }),
      entry('/comfy/unet/flux-q4.gguf', { format: 'gguf', kind: 'model' }),
    ])
    expect(found.bundles).toEqual([{ path: join(dir, 'MOSS-Image/sft'), complete: false }])
    expect(found.files.map((f) => f.path)).toEqual(['/comfy/loras/film.safetensors', '/comfy/vae/flux2-vae.safetensors'])
  })
})

const file = (path: string, rest: Partial<Inspected>) => ({ path, kind: 'unknown' as const, loadable: true, size: 2 ** 30, ...rest })

describe('choicesFrom', () => {
  const bundles = [
    { path: '/m/MOSS-Image/base', complete: true },
    { path: '/m/MOSS-Image/sft', complete: true },
  ]

  it('lets a single-file DiT borrow the bundle of its own variant, at the tiers the engine allows it', () => {
    const found = choicesFrom(bundles, [file('/m/moss_image_sft_int8.safetensors', { kind: 'dit', tiers: ['high'], precision: 'int8' })])
    expect(found.models.at(-1)).toMatchObject({ id: '/m/moss_image_sft_int8.safetensors', tiers: ['high'] })
    expect(found.sources.get('/m/moss_image_sft_int8.safetensors')).toEqual({
      bundle: '/m/MOSS-Image/sft',
      dit: '/m/moss_image_sft_int8.safetensors',
    })
  })

  it('lets a DiT that borrows a bundle without weights take the INT8 text encoder and the small VAE', () => {
    const found = choicesFrom(
      [{ path: '/m/config', complete: false }],
      [
        file('/m/moss_image_sft_int8.safetensors', { kind: 'dit', tiers: ['high'] }),
        file('/m/qwen3.5_9b_bf16.safetensors', { kind: 'text_encoder' }),
        file('/m/qwen3.5_9b_int8_convrot.safetensors', { kind: 'text_encoder' }),
        file('/m/flux2-vae.safetensors', { kind: 'vae' }),
        file('/m/flux2-vae_small.safetensors', { kind: 'vae' }),
      ],
    )
    expect(found.models.map((m) => m.id)).toEqual(['/m/moss_image_sft_int8.safetensors'])
    expect(found.sources.get('/m/moss_image_sft_int8.safetensors')).toEqual({
      bundle: '/m/config',
      dit: '/m/moss_image_sft_int8.safetensors',
      textEncoder: '/m/qwen3.5_9b_int8_convrot.safetensors',
      vae: '/m/flux2-vae_small.safetensors',
    })
  })

  it('lists a DiT that borrows a bundle without weights as lacking the text encoder and VAE files the library does not have', () => {
    const found = choicesFrom([{ path: '/m/config', complete: false }], [file('/m/moss.safetensors', { kind: 'dit' })])
    expect(found.models).toMatchObject([
      {
        id: '/m/moss.safetensors',
        lacking: ['文本编码器文件', 'VAE 文件'],
        note: '缺少文本编码器文件、VAE 文件，请在「模型库」中下载或导入',
      },
    ])
    expect(found.models[0]).not.toHaveProperty('unfit')
    expect([...found.sources]).toEqual([])
    expect(found.skipped.get('/m/moss.safetensors')).toContain('文本编码器')
  })

  it('names the file of each choice, and MOSS-Image as the family of its models', () => {
    const found = choicesFrom(bundles, [
      file('/m/moss_image_sft_int8.safetensors', { kind: 'dit', tiers: ['high'] }),
      file('/m/detail.safetensors', { kind: 'lora' }),
    ])
    expect(found.models.map((m) => [m.file, m.family])).toEqual([
      ['/m/MOSS-Image/base', 'moss-image'],
      ['/m/MOSS-Image/sft', 'moss-image'],
      ['/m/moss_image_sft_int8.safetensors', 'moss-image'],
    ])
    expect(found.loras.map((l) => l.file)).toEqual(['/m/detail.safetensors'])
  })

  it('says of each model that it takes four references at most, besides a picture to start from', () => {
    const found = choicesFrom(bundles, [file('/m/moss_image_sft_int8.safetensors', { kind: 'dit', tiers: ['high'] })])
    expect(found.models.map((m) => m.imageInputs)).toEqual(Array(3).fill({ maxReferences: 4, strength: true }))
  })

  it('names a LoRA with a generic file name after its folder, and keeps edit adapters for references', () => {
    const found = choicesFrom(bundles, [
      file('/m/beauty-lora/pytorch_lora_weights.safetensors', { kind: 'lora' }),
      file('/m/Moss-Image-Edit/adapter_model.safetensors', { kind: 'lora' }),
    ])
    expect(found.loras.map((l) => l.name)).toEqual(['beauty-lora', 'Moss-Image-Edit'])
    expect(found.edits).toEqual(['/m/Moss-Image-Edit/adapter_model.safetensors'])
  })

  it('leaves out files the engine cannot load, and says why', () => {
    const found = choicesFrom(bundles, [file('/m/other.safetensors', { kind: 'lora', loadable: false, note: 'a LoRA for another model' })])
    expect(found.loras).toEqual([])
    expect([...found.skipped]).toEqual([['/m/other.safetensors', 'a LoRA for another model']])
  })

  it('lists a model the engine cannot load as one that does not run, without the engine’s English', () => {
    const found = choicesFrom([], [file('/m/other.safetensors', { kind: 'dit', loadable: false, note: 'unknown layout' })])
    expect(found.models).toMatchObject([{ id: '/m/other.safetensors', capabilities: [], unfit: 'MOSS 本地引擎无法加载这个模型文件' }])
  })

  it('offers a control adapter with the kinds of control image it takes', () => {
    const found = choicesFrom(bundles, [file('/m/control.safetensors', { kind: 'control_adapter', control_kinds: ['color', 'depth'] })])
    expect(found.controls).toMatchObject([{ id: '/m/control.safetensors', kinds: ['color', 'depth'] }])
  })
})

/**
 * The tiers `inspect` answers for each kind of DiT, whatever the card, and those MossInfer 2.3.1's `resolve_tier` runs
 * (planner.cpp:905), as MossStudio picks them (gpuProfile.test.ts): RTX 20 7.5, Volta 7.0, RTX 30 8.6, RTX 50 12.0.
 */
const INSPECTED: Record<string, string[]> = { bf16: ['reference', 'high'], int8: ['high'], w4a4: ['turbo'], nvfp4: ['turbo'] }
it.each<[string, string, number | undefined, string[]]>([
  ['bf16', 'bf16', 7, ['reference']],
  ['bf16', 'bf16', 7.5, ['reference']],
  ['bf16', 'bf16', 8.6, ['reference', 'high']],
  ['bf16', 'bf16', 12, ['reference', 'high']],
  ['bf16', 'bf16', undefined, ['reference', 'high']],
  ['bf16', 'int8', 7.5, ['high']],
  ['bf16', 'int8', 8.6, ['high']],
  ['bf16', 'w4a8', undefined, ['high']],
  ['int8', 'bf16', 7.5, ['high']],
  ['int8', 'int8', 8.6, ['high']],
  ['w4a4', 'bf16', 7.5, ['turbo']],
  ['w4a4', 'int8', 8.6, ['turbo']],
  ['nvfp4', 'int8', 8.9, []],
  ['nvfp4', 'int8', 12, ['turbo']],
])('offers a %s model with a %s text encoder on compute capability %s at %j', (dit, encoder, card, tiers) => {
  expect(tiersFor(INSPECTED[dit]!, dit, encoder, card)).toEqual(tiers)
})

it('says a model this card cannot run does not run, not that a part of it is to be downloaded', () => {
  const nvfp4 = file('/m/sft_nvfp4.safetensors', { kind: 'dit', tiers: ['turbo'], precision: 'nvfp4' })
  const [model] = choicesFrom([], [nvfp4], 8.9).models
  expect([model?.unfit, model?.lacking]).toEqual(['这张显卡不能运行 nvfp4 权重', undefined])
})

it('lists a model that no tier runs on this card as one that does not run, and says why', () => {
  const found = choicesFrom(
    [{ path: '/m/sft', complete: true }],
    [file('/m/sft_nvfp4.safetensors', { kind: 'dit', tiers: ['turbo'], precision: 'nvfp4' })],
    8.9,
  )
  expect(found.models.map((m) => [m.id, m.unfit])).toEqual([
    ['/m/sft', undefined],
    ['/m/sft_nvfp4.safetensors', '这张显卡不能运行 nvfp4 权重'],
  ])
  expect([...found.skipped]).toEqual([['/m/sft_nvfp4.safetensors', '这张显卡不能运行 nvfp4 权重']])
})
