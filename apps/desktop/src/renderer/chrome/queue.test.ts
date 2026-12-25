import type { NodeRecord } from '@picreation/core'
import type { BackendInfo, RunState } from '@picreation/kernel/shared/api'
import { defaultRecipe, IMAGE } from '@picreation/kernel/shared/image'
import { expect, it, vi } from 'vitest'
import { comingText } from './queue'

// The page in a browser, which has no shell: the page's modules read the window and location at import.
vi.hoisted(() => {
  vi.stubGlobal('window', {})
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
})

/** A picture made with `model`, which runs on the backend of the same name. */
const picture = (model: string): NodeRecord => ({
  id: model,
  type: IMAGE,
  position: { x: 0, y: 0 },
  params: {
    name: model,
    recipe: defaultRecipe(
      { model, tier: '', width: 512, height: 512, count: 1 },
      { models: [], capabilities: [], samplers: [], schedulers: [], controls: [] },
    ),
    results: [],
    current: 0,
    size: 260,
  },
})
const nodes = { local: picture('local'), cloud: picture('cloud'), rented: picture('rented') }
const backend = {
  models: ['local', 'cloud', 'rented'].map((id) => ({ id, backend: id })),
  backends: [
    { id: 'local', name: '本机', plugin: 'p', ready: true, offers: {} },
    { id: 'cloud', name: '平台', plugin: 'p', ready: true, offers: {}, cloud: true },
    { id: 'rented', name: '机房', plugin: 'p', ready: true, offers: {}, machine: 'm', billed: true },
  ],
  runsOn: {},
} as unknown as BackendInfo
const yuan = { amount: 0.4, currency: 'CNY' }

it.each<[string, RunState[], string]>([
  ['nothing going', [{ node: 'local', state: 'failed', kind: 'generate', message: '坏了' }], '无'],
  ['only runs here', [{ node: 'local', state: 'queued', kind: 'generate' }], '免费'],
  ['a priced run', [{ node: 'cloud', state: 'queued', kind: 'generate', cost: yuan }], '约 ¥0.40'],
  ['an unpriced platform run', [{ node: 'cloud', state: 'queued', kind: 'generate' }], '价格未知'],
  [
    'a run on a machine paid for by the time',
    [{ node: 'rented', state: 'running', kind: 'generate', progress: 0.5, machine: 'm' }],
    '价格未知',
  ],
  [
    'a priced run and one on a machine paid for by the time',
    [
      { node: 'cloud', state: 'queued', kind: 'generate', cost: yuan },
      { node: 'rented', state: 'queued', kind: 'generate' },
    ],
    '约 ¥0.40 + 价格未知',
  ],
  ['edit steps that cost nothing on a platform’s picture', [{ node: 'cloud', state: 'running', kind: 'steps', progress: 0 }], '免费'],
  [
    'edit steps nobody knows the price of on a picture made here',
    [{ node: 'local', state: 'running', kind: 'steps', progress: 0, unpriced: true }],
    '价格未知',
  ],
])('the queue’s total to come, with %s, names only what is known of it', (_, runs, says) => {
  expect(comingText(runs, nodes, backend)).toBe(says)
})
