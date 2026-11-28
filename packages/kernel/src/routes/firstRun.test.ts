import { tmpdir } from 'node:os'
import type { GpuDevice, Manifest } from '@picreation/plugin-api'
import { expect, it, vi } from 'vitest'
import { APP_MANIFEST } from '../appManifest'
import { Contributions } from '../contributions'
import type { ModelLibrary } from '../modelLibrary'
import type { EnvInfo } from '../shared/api'
import type { SiteFileGroup, SiteStep } from '../shared/sites'
import { firstRunRoutes } from './firstRun'

const GiB = 2 ** 30
const PAGE = 'https://huggingface.co/stabilityai/sdxl-turbo'

/** A plugin with one backend, its environment and one starter plan for 8 GB. */
const MANIFEST: Manifest = {
  schemaVersion: 2,
  id: 'picreation.local',
  version: '1.0.0',
  name: 'Local',
  engines: { '@picreation/plugin-api': '^0.1.0' },
  contributes: {
    backends: [{ id: 'local', name: '本机引擎' }],
    pythonEnvs: [{ id: 'torch', name: '运行环境', project: 'python/', python: '3.12', torch: true, bytes: 2e9 }],
    starterPlans: [
      {
        id: 'turbo',
        name: 'SDXL Turbo',
        backend: 'local',
        env: 'torch',
        page: PAGE,
        vramGb: 8,
        licence: { name: 'NC', url: 'https://example.com/licence', commercial: false },
      },
    ],
  },
}

/** The repository's own folder, named after the model, and a folder inside it that is a model of its own. */
const GROUPS: SiteFileGroup[] = [
  { id: 'vae-group', name: 'vae-fix', files: ['vae-fix/model_index.json'], size: 3e8 },
  { id: 'model-group', name: 'SDXL Turbo', files: ['model_index.json', 'unet/diffusion_pytorch_model.safetensors'], size: 13.9e9 },
]

/**
 * The first run's calls on a machine with `devices`, the plan's environment in `env`, and a site that offers `groups`,
 * or that never answers when `site` is 'silent'.
 */
function serve({
  env = 'absent',
  groups = GROUPS,
  devices,
  site = 'answers',
}: { env?: EnvInfo['state']; groups?: SiteFileGroup[]; devices?: GpuDevice[]; site?: 'answers' | 'silent' } = {}) {
  const contributions = new Contributions(APP_MANIFEST, () => {})
  contributions.rebuild([{ manifest: MANIFEST, builtIn: true, enabled: true }])
  const step: SiteStep = { offer: { id: 'offer-1', site: 'huggingface', page: PAGE, card: { name: 'SDXL Turbo' }, files: [], groups } }
  const sites = {
    siteOffer: vi.fn(() => (site === 'silent' ? new Promise<SiteStep>(() => {}) : Promise.resolve(step))),
    downloadModel: vi.fn(async () => ({ queued: [], already: [] })),
  }
  const envs = {
    info: vi.fn((): EnvInfo => ({ plugin: 'picreation.local', id: 'torch', name: '运行环境', state: env, previous: false })),
    install: vi.fn(async () => {}),
  }
  const library = {
    dir: tmpdir(),
    state: () => ({ found: [{ path: '/no/such/comfy/models', tool: 'ComfyUI' }] }),
  } as unknown as ModelLibrary
  const routes = firstRunRoutes(
    {
      library,
      contributions,
      logs: { add: vi.fn() } as never,
      gpuMonitor: { devices: () => devices ?? [{ index: 0, name: 'RTX 4070', vendor: 'nvidia', totalBytes: 12 * GiB }] },
      envs,
      network: { upstreamOf: async () => 'huggingface' },
    },
    sites,
    () => 32 * GiB,
  )
  return { routes, sites, envs }
}

it('sizes the folder that starting the plan queues, and queues that folder', async () => {
  const { routes, sites } = serve()
  const [plan] = (await routes.firstRun({})).plans
  expect(plan).toMatchObject({ id: 'picreation.local/turbo', engine: { name: '本机引擎', bytes: 2e9 } })
  expect(await routes.starterSize(plan!.id, {})).toEqual({ bytes: 13.9e9 })
  await routes.startStarter(plan!.id, {})
  expect(sites.downloadModel).toHaveBeenCalledWith({ offer: 'offer-1', group: 'model-group' }, {})
})

it('tells the plans, the folders found and the disk while the model site does not answer', async () => {
  const { routes } = serve({ site: 'silent' })
  expect(await routes.firstRun({})).toMatchObject({
    plans: [{ id: 'picreation.local/turbo' }],
    found: [{ tool: 'ComfyUI' }],
    disk: { path: tmpdir() },
  })
})

it.each<[string, EnvInfo['state'], boolean]>([
  ['builds an environment not built yet', 'absent', true],
  ['leaves a ready environment as it is', 'ready', false],
])('starting a plan %s', async (_, env, built) => {
  const { routes, envs } = serve({ env })
  await routes.startStarter('picreation.local/turbo', {})
  expect(envs.install.mock.calls.length > 0).toBe(built)
})

it('a plan whose page has no folder named after the model says why and starts nothing', async () => {
  const { routes, sites, envs } = serve({ groups: [GROUPS[0]!] })
  await expect(routes.starterSize('picreation.local/turbo', {})).rejects.toThrow('没有完整的 diffusers 模型文件夹')
  await expect(routes.startStarter('picreation.local/turbo', {})).rejects.toThrow('没有完整的 diffusers 模型文件夹')
  expect(sites.downloadModel).not.toHaveBeenCalled()
  expect(envs.install).not.toHaveBeenCalled()
})

it('offers no plan on a Mac, whose chip shares the system’s memory', async () => {
  const { routes } = serve({ devices: [{ index: 0, name: 'Apple M3 Max', vendor: 'apple', totalBytes: 64 * GiB, unified: true }] })
  expect(await routes.firstRun({})).toMatchObject({ plans: [] })
})

it('refuses a plan no plugin turned on declares', async () => {
  const { routes } = serve()
  await expect(routes.startStarter('picreation.local/gone', {})).rejects.toThrow('没有叫 picreation.local/gone 的方案')
})
