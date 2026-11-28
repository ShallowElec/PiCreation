import type { ModelEntry } from '@picreation/plugin-api'
import { describe, expect, it } from 'vitest'
import { nothing } from './backend'
import { libraryModels, type Holdings } from './modelQuery'
import type { BackendInfo, BackendModel } from './shared/api'

const lora: ModelEntry = {
  id: 'sha256:aa',
  sha256: 'aa',
  path: '/data/models/film.safetensors',
  copies: [],
  kind: 'lora',
  architecture: 'sd1',
  format: 'safetensors',
  size: 10,
  modified: 0,
  downloaded: true,
  source: {},
  card: { name: 'Film' },
}

const offered = (backend: string, id: string): BackendModel => ({ id, name: id, backend, tiers: [], capabilities: ['text-to-video'] })
const backend = (id: string, missing?: string): BackendInfo['backends'][number] => ({
  id,
  name: id,
  plugin: id,
  ready: true,
  cloud: true,
  ...(missing ? { missing } : {}),
  offers: { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] },
})

const holdings: Holdings = {
  entries: [lora],
  about: () => ({}),
  info: {
    ...nothing(''),
    id: 'keyed',
    name: 'keyed',
    models: [offered('keyed', 'clip-maker'), offered('keyless', 'other-maker')],
    backends: [backend('keyed'), backend('keyless', 'API Key')],
    settings: [],
    credentials: [],
  },
  libraries: [],
  incoming: [{ path: '/data/models/new.safetensors', name: 'New', kind: 'lora', bytes: 4, size: 8 }],
  updates: { 'sha256:aa': { version: 'v2', page: 'https://hub.example/m/1' } },
}

describe('libraryModels', () => {
  it('lists a newer version, a download under way and the models of platforms with a key, each in its state', () => {
    expect(libraryModels(holdings).map(({ id, state, kind, source }) => ({ id, state, kind, source }))).toEqual([
      { id: 'sha256:aa', state: 'update', kind: 'lora', source: 'downloaded' },
      { id: 'download:/data/models/new.safetensors', state: 'downloading', kind: 'lora', source: 'downloaded' },
      { id: 'cloud:keyed:clip-maker', state: 'ready', kind: 'video', source: 'cloud' },
    ])
  })
})
