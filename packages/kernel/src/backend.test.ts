import type { BackendCatalog, LibraryState } from '@picreation/plugin-api'
import { describe, expect, it, vi } from 'vitest'
import type { Input, Recipe } from './shared/image'
import { Backends, requestFor, type BackendCalls, type Job } from './backend'

const recipe: Recipe = {
  prompt: '灯塔',
  negative: '',
  model: 'm',
  tier: 'high',
  vae: '',
  loras: [],
  sampler: 'euler',
  scheduler: 'moss',
  steps: 30,
  cfg: 3,
  shift: 5,
  seed: 10,
  width: 1024,
  height: 768,
  count: 2,
  strength: 0.6,
  control: { adapter: '', kind: 'depth', strength: 0.8, start: 0, end: 0.5 },
}

const catalog = {
  inputs: { init: true, references: true, controls: [{ id: 'adapter.safetensors', name: 'a', kinds: ['depth'] }] },
} as BackendCatalog

const input = (role: Input['role'], asset: string): Input => ({ role, node: asset, asset })
const job = (inputs: Input[], overrides: Partial<Recipe> = {}): Job => ({ node: 'n', recipe: { ...recipe, ...overrides }, inputs })
const files = (asset: string) => `/project/assets/${asset}`

describe('requestFor', () => {
  it('gives each input picture to the backend as a file, in the place its role says', () => {
    const r = requestFor(
      job([input('init', 'a.png'), input('reference', 'b.png'), input('control', 'c.png')]),
      0,
      catalog,
      files,
      '/tmp/0.png',
    )
    expect(r.init).toEqual({ path: '/project/assets/a.png', strength: 0.6 })
    expect(r.references).toEqual(['/project/assets/b.png'])
    expect(r.control).toEqual({
      adapter: 'adapter.safetensors',
      kind: 'depth',
      path: '/project/assets/c.png',
      strength: 0.8,
      start: 0,
      end: 0.5,
    })
  })

  it.each([
    [10, 0, 10],
    [10, 1, 11],
    [null, 1, null],
  ])('makes picture %#2 of a run with a different seed that can be made again', (seed, index, expected) => {
    expect(requestFor(job([], { seed }), index, catalog, files, '/tmp/x.png').seed).toBe(expected)
  })

  it('refuses a layout input when the backend has no control adapter', () => {
    const none = { inputs: { init: true, references: true, controls: [] } } as unknown as BackendCatalog
    expect(() => requestFor(job([input('control', 'c.png')]), 0, none, files, '/tmp/x.png')).toThrow('控制适配器')
  })
})

describe('Backends', () => {
  it('shows the active backend’s library and sends library calls to that backend', async () => {
    const libraryCall = vi.fn(async () => {})
    const shown: (LibraryState | undefined)[] = []
    const backends = new Backends(
      'moss',
      () => [],
      (info) => shown.push(info.library),
    )
    backends.attach(
      [
        { id: 'moss', name: 'MOSS', plugin: 'p' },
        { id: 'fake', name: 'Fake', plugin: 'q' },
      ],
      { libraryCall } as unknown as BackendCalls,
    )
    const state: LibraryState = { items: [], imports: [], found: [] }
    backends.library('fake', state)
    expect(backends.info().library).toBeUndefined()
    backends.library('moss', state)
    expect(shown.at(-1)).toBe(state)
    await backends.libraryCall('download', ['engine:cu13'])
    expect(libraryCall).toHaveBeenCalledWith('moss', 'download', ['engine:cu13'])
  })
})
