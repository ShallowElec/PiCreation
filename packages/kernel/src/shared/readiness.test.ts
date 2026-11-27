import { describe, expect, it } from 'vitest'
import type { ModelEntry, ModelRef } from '@picreation/plugin-api'
import { defaultRecipe, type Offering, type Provenance, type Recipe } from './image'
import { filledRecipe, readiness, type Readiness } from './readiness'

const SHA = 'a1b2c3d4e5'.padEnd(64, '0')
const nothing = { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }
const info: Offering = {
  id: 'local',
  capabilities: ['text-to-image'],
  ...nothing,
  models: [{ id: 'local:base', name: 'Base', tiers: [], backend: 'local', file: '/models/base.safetensors' }],
  backends: [{ id: 'local', offers: { ...nothing, loras: [{ id: 'lora:ink', name: 'Ink', file: '/models/loras/ink.safetensors' }] } }],
}
const entry = (path: string, sha256: string): ModelEntry => ({
  id: `sha256:${sha256}`,
  sha256,
  path,
  copies: [],
  kind: 'model',
  format: 'safetensors',
  size: 1,
  modified: 0,
  downloaded: false,
  source: {},
  card: { name: path },
})
const library = [entry('/models/base.safetensors', SHA)]
const base = defaultRecipe({ model: 'local:base', tier: '', width: 1024, height: 1024, count: 1 }, info)
const recipe = (patch: Partial<Recipe>): Recipe => ({ ...base, ...patch })

const juggernaut: ModelRef = { kind: 'model', name: 'juggernaut', autov2: '0123456789' }
const watercolor: ModelRef = { kind: 'lora', name: 'watercolor', strength: 0.7 }
const made = (plugin: string): Provenance => ({
  app: '1.0.0',
  backend: { id: 'cloud', plugin, version: '1.0.0' },
  models: [{ kind: 'model', id: 'cloud:flux', name: 'Flux Pro', sha256: SHA }],
})
const plugins = [
  { id: 'picreation.cloud-off', name: '云端', enabled: false },
  { id: 'picreation.cloud-on', name: '云端', enabled: true },
]

describe('readiness', () => {
  it.each<[string, Recipe, Provenance | undefined, Readiness]>([
    ['ready with a model and a LoRA the backend offers', recipe({ loras: [{ id: 'lora:ink', strength: 1 }] }), undefined, { ready: true }],
    ['ready once a model picked since stands in for the model the file named', recipe({ refs: [juggernaut] }), undefined, { ready: true }],
    [
      'a missing model, by its ref with the hash',
      recipe({ model: 'juggernaut', refs: [juggernaut] }),
      undefined,
      { needs: [{ kind: 'model', ref: juggernaut }] },
    ],
    ['a missing LoRA', recipe({ refs: [watercolor] }), undefined, { needs: [{ kind: 'lora', ref: watercolor }] }],
    [
      'a model made here whose backend is gone, by the file it used',
      recipe({ model: 'cloud:flux' }),
      made('picreation.cloud-on'),
      { needs: [{ kind: 'model', ref: { kind: 'model', name: 'Flux Pro', sha256: SHA } }] },
    ],
    [
      'the plugin of the backend that made it, not installed',
      recipe({ model: 'cloud:flux' }),
      made('picreation.cloud-gone'),
      { needs: [{ kind: 'plugin', id: 'picreation.cloud-gone', name: 'picreation.cloud-gone', installed: false }] },
    ],
    [
      'the plugin of the backend that made it, turned off',
      recipe({ model: 'cloud:flux' }),
      made('picreation.cloud-off'),
      { needs: [{ kind: 'plugin', id: 'picreation.cloud-off', name: '云端', installed: true }] },
    ],
  ])('says %s', (_, r, provenance, expected) => {
    expect(readiness(r, info, library, plugins, provenance)).toEqual(expected)
  })
})

describe('filledRecipe', () => {
  it('puts a ref whose file has landed in the library in place, and is null while none has', () => {
    const missing = recipe({ model: 'old-base', refs: [{ kind: 'model', name: 'old-base', sha256: SHA }, watercolor] })
    expect(filledRecipe(missing, info, [])).toBeNull()
    expect(filledRecipe(missing, info, library)).toMatchObject({ model: 'local:base', refs: [watercolor] })
  })
})
