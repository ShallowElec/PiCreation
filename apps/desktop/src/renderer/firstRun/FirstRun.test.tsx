import type { DownloadGroup } from '@picreation/kernel/shared/models'
import type { Session } from '@picreation/kernel/shared/api'
import type { FirstRunInfo } from '@picreation/kernel/shared/firstRun'
import { expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { FirstRun } from './FirstRun'

// The page in a browser, which has no shell: the page's modules read the window and location at import. React checks
// the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const model = (id: string, backend: string) => ({ id, name: id, backend, tiers: [], capabilities: ['text-to-image'] })

const INFO: FirstRunInfo = {
  plans: [
    {
      id: 'sdxl-turbo',
      vramGb: 8,
      engine: { plugin: 'diffusers', env: 'diffusers', name: 'Diffusers', bytes: 2e9 },
      model: { name: 'SDXL Turbo', page: 'https://huggingface.co/stabilityai/sdxl-turbo', bytes: 7e9 },
    },
  ],
  found: [],
  servers: [],
  disk: { path: '/data/models', freeBytes: 100e9, totalBytes: 500e9 },
}

/**
 * A first run on a machine whose local backend runs `local`, beside a platform that lacks its key and a backend that
 * has not started, with `downloads` under way.
 */
function firstRun(local: string[], downloads: Partial<DownloadGroup>[] = []) {
  vi.spyOn(api, 'firstRun').mockResolvedValue(INFO)
  const session = {
    document: { nodes: {}, edges: {} },
    rev: 0,
    runs: [],
    backend: {
      id: 'local',
      ready: local.length > 0,
      models: [...local.map((id) => model(id, 'local')), model('cloud-a', 'cloud'), model('slow-a', 'starting')],
      backends: [
        { id: 'local', ready: local.length > 0 },
        { id: 'cloud', ready: true, cloud: true, missing: 'API 密钥', name: '云', plugin: 'cloud' },
        { id: 'starting', ready: false },
      ],
    },
    app: { projects: '/data/projects' },
    gpu: { devices: [{ index: 0, name: 'RTX 4070', totalBytes: 12 * 2 ** 30 }] },
    envs: [],
    downloads: { downloads, upstreams: [] },
    plugins: { plugins: [] },
    components: [],
    models: { models: [], found: [] },
    contributions: { entries: [] },
    principal: { scopes: ['view', 'manage'] },
  }
  return new Store(session as unknown as Session, { state: 'idle' })
}

const none = () => undefined

it.each([
  ['the models that can run', ['sketch', 'paint'], '2 个模型可用'],
  ['the plan to download when only models without an engine or a key are offered', [], '开始下载'],
])('the local way shows %s', async (_, local, said) => {
  const page = mount(<FirstRun store={firstRun(local)} onFirstPicture={none} onDone={none} />)
  await page.settle()
  expect(page.text()).toContain(said)
})

it.each([
  ['while one runs', 'running', true],
  ['not while none runs', 'done', false],
] as const)('the map says downloads go on in the background only %s', async (_, state, said) => {
  const page = mount(<FirstRun store={firstRun([], [{ id: 'a', state }])} onFirstPicture={none} onDone={none} />)
  await page.settle()
  expect(page.text().includes('下载在后台进行')).toBe(said)
})
