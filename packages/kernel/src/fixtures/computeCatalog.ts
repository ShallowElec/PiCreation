import type { BackendInfo, BackendModel } from '../shared/api'

const offers = { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }
const model = (id: string, backend: string, capabilities = ['text-to-image']): BackendModel => ({
  id,
  backend,
  capabilities,
  name: id,
  tiers: ['high'],
})

/** The default and one copy of a local model are on a platform, itself hosted on another machine. */
export function computeCatalog(): BackendInfo {
  return {
    runsOn: { shared: 'provider' },
    backends: [
      { id: 'provider', name: 'Platform', plugin: 'platform', ready: true, offers, cloud: true, machine: 'server' },
      { id: 'desk', name: 'Studio', plugin: 'studio', ready: true, offers },
      { id: 'worker', name: 'GPU', plugin: 'studio', ready: true, offers, machine: 'mine' },
    ],
    models: [
      model('cloud', 'provider'),
      model('unknown', 'gone'),
      { ...model('oversize', 'desk'), unfit: 'Out of memory' },
      model('shared', 'provider'),
      model('shared', 'desk'),
      model('local', 'desk'),
      model('remote', 'worker'),
      model('animate', 'worker', ['image-to-video']),
      model('movie', 'worker', ['text-to-video']),
    ],
  }
}
