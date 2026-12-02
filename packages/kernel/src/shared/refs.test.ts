import { describe, expect, it } from 'vitest'
import type { Choice, ModelEntry, ModelRef } from '@picreation/plugin-api'
import { defaultRecipe, type Offering } from './image'
import { applyRefs, resolveRefs } from './refs'

const SHA = 'a1b2c3d4e5'.padEnd(64, '0')

const entry = (path: string, sha256: string, architecture?: string): ModelEntry => ({
  id: `sha256:${sha256}`,
  sha256,
  path,
  copies: [],
  kind: 'model',
  ...(architecture ? { architecture } : {}),
  format: 'safetensors',
  size: 1,
  modified: 0,
  downloaded: false,
  source: {},
  card: { name: path },
})

const model = (id: string, name: string, more: Partial<Choice> = {}) => ({ id, name, tiers: [], backend: 'local', ...more })
const nothing = { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }
const info: Offering = {
  capabilities: ['text-to-image'],
  ...nothing,
  models: [
    model('local:renamed', 'My Base', { file: '/models/renamed.safetensors' }),
    model('local:juggernaut', 'Juggernaut XL v9', { family: 'sdxl' }),
    model('local:sd_xl_base_1.0', 'sd_xl_base_1.0'),
  ],
  backends: [
    {
      id: 'local',
      offers: {
        ...nothing,
        loras: [{ id: 'lora:ink', name: 'Ink', file: '/models/loras/ink_wash.safetensors' }],
        vaes: [{ id: 'vae:fix', name: 'sdxl-vae-fp16-fix' }],
      },
    },
  ],
}
const library = [entry('/models/renamed.safetensors', SHA, 'sdxl'), entry('/models/loras/ink_wash.safetensors', 'fe'.repeat(32))]

describe('resolveRefs', () => {
  it.each<[string, ModelRef, string | undefined]>([
    ["the file's SHA-256, under another name", { kind: 'model', name: 'sd_xl_base_1.0', sha256: SHA }, 'local:renamed'],
    ["the file's AutoV2, under another name", { kind: 'model', name: 'sd_xl_base_1.0', autov2: 'a1b2c3d4e5' }, 'local:renamed'],
    [
      'its exact name, with a hash no file here has',
      { kind: 'model', name: 'sd_xl_base_1.0', autov2: '9999999999' },
      'local:sd_xl_base_1.0',
    ],
    [
      "a name loosely, in the ref's family",
      { kind: 'model', name: 'juggernaut-xl-v9', family: 'sdxl', blake3: 'ab'.repeat(32) },
      'local:juggernaut',
    ],
    ['a name loosely, in another family', { kind: 'model', name: 'juggernaut-xl-v9', family: 'sd1' }, undefined],
    ['a name loosely, with no family', { kind: 'model', name: 'juggernaut-xl-v9' }, undefined],
    ['nothing it answers to', { kind: 'model', name: 'nowhere', autov2: '0000000000' }, undefined],
  ])('finds a model by %s', (_, ref, id) => {
    const resolved = resolveRefs([ref], info, library)
    expect([resolved.model, resolved.unresolved]).toEqual([id, id ? [] : [ref]])
  })

  it("finds LoRAs and the VAE among what the model's backend offers, LoRAs with their strengths", () => {
    const refs: ModelRef[] = [
      { kind: 'lora', name: 'ink_wash', strength: 0.7 },
      { kind: 'lora', name: 'missing', autov3: '0123456789ab' },
      { kind: 'vae', name: 'sdxl-vae-fp16-fix' },
    ]
    expect(resolveRefs(refs, info, library, 'local:juggernaut')).toEqual({
      loras: [{ id: 'lora:ink', strength: 0.7 }],
      vae: 'vae:fix',
      unresolved: [refs[1]],
    })
  })

  it('leaves the LoRAs to find while the model runs on no backend, as no backend’s LoRAs are its', () => {
    const refs: ModelRef[] = [{ kind: 'lora', name: 'ink_wash', strength: 0.7 }]
    expect(resolveRefs(refs, info, library, 'nowhere')).toEqual({ loras: [], unresolved: refs })
  })
})

describe('applyRefs', () => {
  it('puts the ids of what it finds in place and keeps only the rest in refs', () => {
    const recipe = {
      ...defaultRecipe({ model: '', tier: '', width: 512, height: 512, count: 1 }, { ...info, models: [] }),
      model: 'local:juggernaut',
      refs: [
        { kind: 'model' as const, name: 'nowhere' },
        { kind: 'lora' as const, name: 'Ink', strength: 0.5 },
      ],
    }
    expect(applyRefs(recipe, info, library)).toMatchObject({
      model: 'local:juggernaut',
      loras: [{ id: 'lora:ink', strength: 0.5 }],
      vae: '',
      refs: [{ kind: 'model', name: 'nowhere' }],
    })
  })
})
