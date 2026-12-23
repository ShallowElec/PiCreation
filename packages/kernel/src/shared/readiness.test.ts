import { describe, expect, it } from 'vitest'
import type { ModelEntry, ModelRef } from '@picreation/plugin-api'
import type { LibraryEntry } from './models'
import type { PluginInfo } from './api'
import { defaultRecipe, type Offering, type Provenance, type Recipe } from './image'
import { readiness, type Readiness } from './readiness'

const SHA = 'a1b2c3d4e5'.padEnd(64, '0')
const KEPT = 'f6e5d4c3b2'.padEnd(64, '0')
const REMOTE = '9a8b7c6d5e'.padEnd(64, '0')
const nothing = { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }
const info: Offering = {
  capabilities: ['text-to-image'],
  ...nothing,
  models: [
    { id: 'local:base', name: 'Base', tiers: [], backend: 'local', file: '/models/base.safetensors' },
    { id: 'other:xl', name: 'XL', tiers: [], backend: 'other' },
  ],
  backends: [
    { id: 'local', offers: { ...nothing, loras: [{ id: 'lora:sketch', name: 'Sketch' }] } },
    { id: 'other', offers: { ...nothing, loras: [{ id: 'lora:ink', name: 'Ink' }] } },
  ],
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
const { path: _, ...remoteOnly } = entry('/worker/remote.safetensors', REMOTE)
const library: LibraryEntry[] = [
  entry('/models/base.safetensors', SHA),
  { ...entry('/models/kept.safetensors', KEPT), card: { name: 'Kept' } },
  { ...remoteOnly, card: { name: 'Remote' }, machines: { 'm-a': { present: true, checkedAt: 1 } } },
]
const base = defaultRecipe({ model: 'local:base', tier: '', width: 1024, height: 1024, count: 1 }, info)
const recipe = (patch: Partial<Recipe>): Recipe => ({ ...base, ...patch })

const juggernaut: ModelRef = { kind: 'model', name: 'juggernaut', autov2: '0123456789' }
const watercolor: ModelRef = { kind: 'lora', name: 'watercolor', strength: 0.7 }
const ink: ModelRef = { kind: 'lora', name: 'Ink', strength: 0.5 }
const sketch: ModelRef = { kind: 'lora', name: 'Sketch' }
const made = (plugin: string, sha256 = SHA): Provenance => ({
  app: '1.0.0',
  backend: { id: 'cloud', plugin, version: '1.0.0' },
  models: [{ kind: 'model', id: 'cloud:flux', name: 'Flux Pro', sha256 }],
})
type Plugin = Pick<PluginInfo, 'id' | 'name' | 'enabled' | 'state'>
const plugin = (id: string, state: PluginInfo['state']): Plugin => ({ id, name: '云端', enabled: state !== 'off', state })
const plugins = [
  plugin('picreation.cloud-on', 'active'),
  plugin('picreation.cloud-off', 'off'),
  plugin('picreation.cloud-crashed', 'crashed'),
]
const empty: Offering = { ...info, models: [], backends: [] }
/** Remote machine `m-a` connected, whose backend offers the model only that machine holds. */
const withMachine: Offering = {
  capabilities: ['text-to-image'],
  ...nothing,
  models: [{ id: `sha256:${REMOTE}`, name: 'Remote', tiers: [], backend: 'fake@m-a', sha256: REMOTE }],
  backends: [{ id: 'fake@m-a', offers: nothing, machine: 'm-a' }],
}
const remote: ModelRef = { kind: 'model', name: 'Remote', sha256: REMOTE }
const KJ = '节点包 ComfyUI-KJNodes'
const UMT5 = '模型文件 umt5_xxl_fp8.safetensors'
/** `local:base` listed as still lacking a node pack and a model file. */
const lacks: Offering = {
  capabilities: ['text-to-image'],
  ...nothing,
  models: [{ id: 'local:base', name: 'Base', tiers: [], backend: 'local', lacking: [KJ, UMT5] }],
  backends: [{ id: 'local', offers: nothing }],
}
/** `local:base` as the file `known` says, listed as lacking its text encoder. */
const lacksPart = (known: { file: string } | { sha256: string }): Offering => ({
  ...lacks,
  models: [{ id: 'local:base', name: 'Base', tiers: [], backend: 'local', capabilities: [], lacking: ['Qwen3 4B'], ...known }],
})

describe('readiness', () => {
  it.each<[string, Recipe, Offering, Provenance | undefined, Plugin[], Readiness]>([
    ['ready with a model the backend offers', recipe({}), info, undefined, plugins, { ready: true }],
    [
      'ready once a model picked since stands in for the model the file named',
      recipe({ refs: [juggernaut] }),
      info,
      undefined,
      plugins,
      { ready: true },
    ],
    [
      'a missing model, by its ref with the hash',
      recipe({ model: 'juggernaut', refs: [juggernaut] }),
      info,
      undefined,
      plugins,
      { needs: [{ kind: 'model', ref: juggernaut, here: 'none' }] },
    ],
    [
      'a missing LoRA',
      recipe({ refs: [watercolor] }),
      info,
      undefined,
      plugins,
      { needs: [{ kind: 'lora', ref: watercolor, here: 'none' }] },
    ],
    [
      "a LoRA the model's backend offers and the active one does not, for the recipe to take while it keeps the others",
      recipe({ model: 'other:xl', refs: [ink, watercolor] }),
      info,
      undefined,
      plugins,
      {
        needs: [
          { kind: 'lora', ref: ink, here: 'offered' },
          { kind: 'lora', ref: watercolor, here: 'none' },
        ],
        fill: { model: 'other:xl', loras: [{ id: 'lora:ink', strength: 0.5 }], vae: base.vae, refs: [watercolor] },
      },
    ],
    [
      "a LoRA only the active backend offers, not the model's",
      recipe({ model: 'other:xl', refs: [sketch] }),
      info,
      undefined,
      plugins,
      { needs: [{ kind: 'lora', ref: sketch, here: 'none' }] },
    ],
    [
      'the file a model made here used, which the library has and a backend offers, for the recipe to take',
      recipe({ model: 'cloud:flux' }),
      info,
      made('picreation.cloud-on'),
      plugins,
      {
        needs: [{ kind: 'model', ref: { kind: 'model', name: 'Flux Pro', sha256: SHA }, here: 'offered' }],
        fill: { model: 'local:base', loras: [], vae: base.vae, refs: [] },
      },
    ],
    [
      'the file a model made here used, which the library has and no backend offers, not to be fetched again',
      recipe({ model: 'cloud:flux' }),
      info,
      made('picreation.cloud-on', KEPT),
      plugins,
      { needs: [{ kind: 'model', ref: { kind: 'model', name: 'Flux Pro', sha256: KEPT }, here: 'library' }] },
    ],
    [
      'a model named by its file’s hash, made elsewhere, which the library has and no backend offers',
      recipe({ model: `sha256:${KEPT}` }),
      info,
      undefined,
      plugins,
      { needs: [{ kind: 'model', ref: { kind: 'model', name: 'Kept', sha256: KEPT }, here: 'library' }] },
    ],
    [
      'a model named by its file’s hash, which only a remote machine holds, still to be fetched here',
      recipe({ model: `sha256:${REMOTE}` }),
      info,
      undefined,
      plugins,
      { needs: [{ kind: 'model', ref: { kind: 'model', name: 'Remote', sha256: REMOTE }, here: 'none' }] },
    ],
    [
      'the plugin of the backend that made it, not installed',
      recipe({ model: 'cloud:flux' }),
      info,
      made('picreation.cloud-gone'),
      plugins,
      { needs: [{ kind: 'plugin', id: 'picreation.cloud-gone', name: 'picreation.cloud-gone', state: 'missing' }] },
    ],
    [
      'the plugin of the backend that made it, turned off',
      recipe({ model: 'cloud:flux' }),
      info,
      made('picreation.cloud-off'),
      plugins,
      { needs: [{ kind: 'plugin', id: 'picreation.cloud-off', name: '云端', state: 'off' }] },
    ],
    [
      'the plugin of the backend that made it, crashed',
      recipe({ model: 'cloud:flux' }),
      info,
      made('picreation.cloud-crashed'),
      plugins,
      { needs: [{ kind: 'plugin', id: 'picreation.cloud-crashed', name: '云端', state: 'crashed' }] },
    ],
    [
      'checking while the plugin of the backend that made it starts',
      recipe({ model: 'cloud:flux' }),
      info,
      made('picreation.cloud-on'),
      [plugin('picreation.cloud-on', 'starting')],
      { checking: true },
    ],
    [
      'checking while any plugin starts, for a model no backend offers yet',
      recipe({ model: 'juggernaut', refs: [juggernaut] }),
      info,
      undefined,
      [plugin('picreation.other', 'starting')],
      { checking: true },
    ],
    [
      'a model only a remote machine’s backend offers, for the recipe to take as it is sent to run there',
      recipe({ model: 'remote', refs: [remote] }),
      withMachine,
      undefined,
      plugins,
      {
        needs: [
          { kind: 'model', ref: remote, here: 'remote', model: `sha256:${REMOTE}`, machines: [{ machine: 'm-a', backend: 'fake@m-a' }] },
        ],
        fill: { model: `sha256:${REMOTE}`, loras: [], vae: base.vae, refs: [] },
      },
    ],
    ['nothing with no backend to offer a model', recipe({ model: '' }), empty, undefined, plugins, null],
    [
      'a value set for a field its model no longer has',
      recipe({
        plugins: { 'acme.flow': { '7.length': 6 } },
        modelFields: { 'acme.flow': { '7.length': { model: 'local:base', title: '时长' } } },
      }),
      info,
      undefined,
      plugins,
      { needs: [{ kind: 'field', plugin: 'acme.flow', id: '7.length', title: '时长' }] },
    ],
    [
      'ready with a value set for another model’s field',
      recipe({
        plugins: { 'acme.flow': { '7.length': 6 } },
        modelFields: { 'acme.flow': { '7.length': { model: 'other:xl', title: '时长' } } },
      }),
      info,
      undefined,
      plugins,
      { ready: true },
    ],
    [
      'one need for each thing its model’s backend says the model still lacks',
      recipe({}),
      lacks,
      undefined,
      plugins,
      {
        needs: [
          { kind: 'engine', what: KJ, backend: 'local' },
          { kind: 'engine', what: UMT5, backend: 'local' },
        ],
      },
    ],
    [
      'that what a model file lacks is a file too',
      recipe({}),
      lacksPart({ file: '/models/base.gguf' }),
      undefined,
      plugins,
      { needs: [{ kind: 'engine', what: 'Qwen3 4B', backend: 'local', file: true }] },
    ],
    [
      'that what a worker’s model file lacks is a file too, known here by its hash alone',
      recipe({}),
      lacksPart({ sha256: REMOTE }),
      undefined,
      plugins,
      { needs: [{ kind: 'engine', what: 'Qwen3 4B', backend: 'local', file: true }] },
    ],
  ])('says %s', (_, r, offering, provenance, on, expected) => {
    expect(readiness(r, offering, library, on, provenance)).toEqual(expected)
  })
})
