import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readManifest, type GpuDevice, type Manifest } from '@picreation/plugin-api'
import { expect, it, vi } from 'vitest'
import { APP_MANIFEST } from '../appManifest'
import { Clients } from '../clients'
import { Contributions } from '../contributions'
import type { GatewayLink } from '../gatewayLink'
import type { ModelLibrary } from '../modelLibrary'
import type * as FirstRun from '../firstRun'
import type { EnvInfo } from '../shared/api'
import type { Principal } from '../shared/auth'
import type { SiteFileGroup, SiteStep } from '../shared/sites'
import { Workspace } from '../workspace'
import { firstRunRoutes } from './firstRun'

/** The folders whose disk the first run measured, in order. */
const measured = vi.hoisted(() => [] as string[])
vi.mock('../firstRun', async (actual) => {
  const real = await actual<typeof FirstRun>()
  return { ...real, diskOf: (path: string) => (measured.push(path), real.diskOf(path)) }
})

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
        licence: { id: 'LicenseRef-NC', name: 'NC', commercial: false },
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
  manifest = MANIFEST,
  sampleBoard,
  projects,
  gateway,
  clients = new Clients(
    () => {},
    () => {},
  ),
  project = { name: '未命名项目', dir: '/srv/people/a/projects/未命名项目' },
}: {
  env?: EnvInfo['state']
  groups?: SiteFileGroup[]
  devices?: GpuDevice[]
  site?: 'answers' | 'silent'
  manifest?: Manifest
  sampleBoard?: string
  /** The person's projects folder, else the workspace's. */
  projects?: string
  /** The server's gateway that started the kernel. */
  gateway?: Pick<GatewayLink, 'ask'>
  /** The pages open on the project. */
  clients?: Clients
  /** The open project, which holds nothing. */
  project?: { name: string; dir: string }
} = {}) {
  const contributions = new Contributions(APP_MANIFEST, () => {})
  contributions.rebuild([{ manifest, builtIn: true, enabled: true }])
  const step: SiteStep = { offer: { id: 'offer-1', site: 'huggingface', page: PAGE, card: { name: 'SDXL Turbo' }, files: [], groups } }
  const sites = {
    siteOffer: vi.fn(() => (site === 'silent' ? new Promise<SiteStep>(() => {}) : Promise.resolve(step))),
    downloadModel: vi.fn(async () => ({ queued: ['file-1', 'file-2'], already: [] })),
    unpack: vi.fn(),
  }
  const envs = {
    info: vi.fn((): EnvInfo => ({ plugin: 'picreation.local', id: 'torch', name: '运行环境', state: env, previous: false })),
    install: vi.fn(async () => {}),
  }
  const queue = { forStarter: vi.fn() }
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
      queue,
      persons: { get: () => ({ projects }) },
      workspace: new Workspace('/no/such/workspace', '/no/such/prefs.json'),
      projects: { isOpen: () => gateway !== undefined, removeEmpty: vi.fn() },
      current: vi.fn(() => ({ project, bus: { document: { nodes: {}, edges: {} } } })) as never,
      gateway: gateway as GatewayLink | undefined,
      clients,
      sampleBoard,
    },
    sites,
    () => 32 * GiB,
  )
  return { routes, sites, envs, queue }
}

it('sizes the folder that starting the plan queues, and queues that folder as the plan’s', async () => {
  const { routes, sites, queue } = serve()
  const [plan] = (await routes.firstRun({})).plans
  expect(plan).toMatchObject({ id: 'picreation.local/turbo', engine: { backend: 'local', name: '本机引擎', bytes: 2e9 } })
  expect(await routes.starterSize(plan!.id, {})).toEqual({ bytes: 13.9e9 })
  await routes.startStarter(plan!.id, {})
  expect(sites.downloadModel).toHaveBeenCalledWith({ offer: 'offer-1', group: 'model-group' }, {})
  expect(queue.forStarter).toHaveBeenCalledWith(['file-1', 'file-2'], 'picreation.local/turbo')
})

it('tells the plans, the folders found and the disk while the model site does not answer', async () => {
  const { routes } = serve({ site: 'silent' })
  expect(await routes.firstRun({})).toMatchObject({
    plans: [{ id: 'picreation.local/turbo' }],
    found: [{ tool: 'ComfyUI' }],
    disk: { path: tmpdir() },
  })
})

it('tells the space left on the disk of the person’s projects folder', async () => {
  const { routes } = serve({ projects: tmpdir() })
  const { projectsDisk } = await routes.firstRun({})
  expect(projectsDisk.totalBytes).toBeGreaterThan(0)
  expect(projectsDisk.freeBytes).toBeLessThanOrEqual(projectsDisk.totalBytes)
})

it.each([
  ['/app/resources/sample-board.picreation', true],
  [undefined, false],
])('offers the sample board only when the app came with one: %s', async (sampleBoard, offered) => {
  const { routes } = serve(sampleBoard === undefined ? {} : { sampleBoard })
  expect(await routes.firstRun({})).toMatchObject({ sampleBoard: offered })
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

/** The diffusers plugin's own manifest, which holds the starter plans the first run offers. */
function diffusers(): Manifest {
  const read = readManifest(
    JSON.parse(readFileSync(new URL('../../../../plugins/backend-diffusers/manifest.json', import.meta.url), 'utf8')),
  )
  if (!read.ok) throw new Error(read.reason)
  return read.manifest
}

// The first picture comes soonest from the smallest model that makes good ones; the bigger ones stay to choose from.
it.each<[number, string[]]>([
  [6, ['sd15']],
  [8, ['sdxl-turbo', 'sd15']],
  [12, ['sdxl-turbo', 'sd15', 'sdxl']],
  [16, ['sdxl-turbo', 'sd15', 'sdxl']],
  [24, ['sdxl-turbo', 'sd15', 'sdxl', 'flux-schnell']],
])('on a %i GB card the first run recommends the first of %j and offers the rest', async (vramGb, plans) => {
  const devices: GpuDevice[] = [{ index: 0, name: 'RTX', vendor: 'nvidia', totalBytes: vramGb * GiB }]
  const { routes } = serve({ manifest: diffusers(), devices })
  const offered = (await routes.firstRun({})).plans.map((p) => p.id)
  expect(offered).toEqual(plans.map((id) => `picreation.backend-diffusers/${id}`))
})

/** A member's page on a server, and the gateway that started the kernel, which records what it is asked. */
const MEMBER: Principal = {
  id: 'a',
  name: '小林',
  kind: 'person',
  scopes: ['view', 'edit', 'run', 'own'],
  account: 'a',
  createdAt: 0,
  expiresAt: null,
}
const askedGateway = () => ({ ask: vi.fn(() => new Promise<never>(() => {})) })

it.each<[string, string | undefined, string | undefined, string]>([
  ['the folder they chose', '/data/mine', '/srv/people/a', '/data/mine'],
  ['on a server, the one in their own folder', undefined, '/srv/people/a', join('/srv/people/a', 'projects')],
  ['on their own computer, the kernel’s', undefined, undefined, '/no/such/workspace'],
])('measures the disk of the person’s projects folder: %s', async (_, projects, root, folder) => {
  const { routes } = serve({ projects })
  measured.length = 0
  await routes.firstRun(root === undefined ? {} : { principal: { ...MEMBER, root } })
  expect(measured).toContain(folder)
})

it.each<[string, Principal, (clients: Clients) => void, boolean]>([
  ['deletes the person’s own empty project once the page that asked has left and no other page is open', MEMBER, () => {}, true],
  ['keeps the empty project while another page has it open', MEMBER, (c) => void c.connect('other-tab', MEMBER), false],
  ['keeps an empty project shared with the person, which is its owner’s', { ...MEMBER, projectOwner: '阿明' }, () => {}, false],
])('on a server, opening the sample from an empty 未命名项目 %s', async (_, principal, before, deleted) => {
  const gateway = askedGateway()
  const clients = new Clients(
    () => {},
    () => {},
  )
  const leave = clients.connect('tab', principal)
  before(clients)
  const { routes } = serve({ gateway, clients, sampleBoard: '/app/sample.picreation' })
  await routes.openSampleBoard({ principal, client: 'tab' })
  // Not while the page that asked is still there, waiting for the answer to go to the sample.
  expect(gateway.ask).not.toHaveBeenCalled()
  leave()
  expect(gateway.ask.mock.calls).toEqual(deleted ? [['removeEmpty', { account: 'a', dir: '/srv/people/a/projects/未命名项目' }]] : [])
})
