import { describe, expect, it } from 'vitest'
import type { ModelEntry } from '@picreation/plugin-api'
import { choicesFrom } from './models.ts'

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

  it('names the file and family of each model and LoRA, so the app can tell their hashes', () => {
    const found = choicesFrom([entry({ architecture: 'sdxl' }), entry({ path: '/l', architecture: 'sd1', kind: 'lora' })])
    expect([...found.models, ...found.loras].map((c) => [c.file, c.family])).toEqual([
      ['/m', 'sdxl'],
      ['/l', 'sd1'],
    ])
  })

  it('names a model by its card and says its family and size', () => {
    const [model] = choicesFrom([entry({ architecture: 'sdxl', card: { name: 'SDXL Turbo' } })]).models
    expect(model).toMatchObject({ id: '/m', name: 'SDXL Turbo', note: 'SDXL · 2.0 GB' })
  })
})
