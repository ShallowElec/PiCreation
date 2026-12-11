import type { NodeRecord } from '@picreation/core'
import type { RunState } from '@picreation/kernel/shared/api'
import { defaultRecipe, IMAGE } from '@picreation/kernel/shared/image'
import { expect, it } from 'vitest'
import { isLocalGpuBusy } from './gpuBusy'

const info = {
  models: [
    { id: 'moss-image', backend: 'moss' },
    { id: 'seedream', backend: 'ark' },
  ],
  backends: [
    { id: 'moss', cloud: false },
    { id: 'ark', cloud: true },
  ],
}
const picture = (id: string, model: string): NodeRecord => ({
  id,
  type: IMAGE,
  position: { x: 0, y: 0 },
  params: {
    name: id,
    recipe: defaultRecipe(
      { model, tier: '', width: 512, height: 512, count: 1 },
      { models: [], capabilities: [], samplers: [], schedulers: [], controls: [] },
    ),
    results: [],
    current: 0,
    size: 260,
  },
})
const nodes = { local: picture('local', 'moss-image'), cloud: picture('cloud', 'seedream') }

it.each<[string, RunState[], boolean]>([
  ['a local model running', [{ node: 'local', state: 'running', kind: 'generate', progress: 0.3 }], true],
  ['a cloud model running', [{ node: 'cloud', state: 'running', kind: 'generate', progress: 0.3 }], false],
  ['a local model only queued', [{ node: 'local', state: 'queued', kind: 'generate' }], false],
  ['no run', [], false],
])('says whether the GPU is busy with %s', (_, runs, busy) => {
  expect(isLocalGpuBusy(runs, nodes, info)).toBe(busy)
})
