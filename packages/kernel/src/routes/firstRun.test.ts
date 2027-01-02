import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { readManifest, type GpuDevice, type Manifest } from '@picreation/plugin-api'
import { expect, it, vi } from 'vitest'
import { APP_MANIFEST } from '../appManifest'
import { Clients } from '../clients'
import { Contributions } from '../contributions'
import type { GatewayLink } from '../gatewayLink'
import type { ModelLibrary } from '../modelLibrary'
import type { EnvInfo } from '../shared/api'
import type { Principal } from '../shared/auth'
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
    modelFamilies: [{ id: 'sdxl', name: 'SDXL', kind: 'image', promptLanguages: ['en'] }],
    starterPlans: [
      {
        id: 'turbo',
        family: 'sdxl',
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
  gateway,
  clients = new Clients(
    () => {},
    () => {},
  ),
  project = { name: '未命名项目', dir: '/srv/people/a/projects/未命名项目' },
  paying,
}: {
  env?: EnvInfo['state']
  groups?: SiteFileGroup[]
  devices?: GpuDevice[]
  site?: 'answers' | 'silent'
  manifest?: Manifest
  sampleBoard?: string
  /** The server's gateway that started the kernel. */
  gateway?: Pick<GatewayLink, 'ask'>
  /** The pages open on the project. */
  clients?: Clients
  /** The open project, which holds nothing. */
  project?: { name: string; dir: string }
  /** The account with a paid request still open in it. */
  paying?: string | undefined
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
    joinInstall: vi.fn(),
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
      projects: { isOpen: async () => gateway !== undefined, removeEmpty: vi.fn() },
      current: vi.fn(() => ({
        project,
        bus: { document: { nodes: {}, edges: {} } },
        openRequests: (of: string) => (of === paying ? [{}] : []),
      })) as never,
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
    plans: [{ id: 'picreation.local/turbo', model: { promptLanguages: ['en'] } }],
    found: [{ tool: 'ComfyUI' }],
    disk: { path: tmpdir() },
  })
})

it('uses the exact repository’s prompt languages before downloading a starter model', async () => {
  const facts = [{ topic: 'writing' as const, text: 'Bilingual', source: 'official' as const, url: PAGE, checked: '2027-01-01' }]
  const manifest = {
    ...MANIFEST,
    contributes: {
      ...MANIFEST.contributes,
      modelSheets: [
        { id: 'family', of: [{ family: 'sdxl' }], facts, promptLanguages: ['en'] },
        { id: 'turbo', of: [{ repo: 'stabilityai/sdxl-turbo' }], facts, promptLanguages: ['en', 'zh'] },
      ],
    },
  }
  const { routes } = serve({ manifest })
  expect((await routes.firstRun({})).plans[0]?.model.promptLanguages).toEqual(['en', 'zh'])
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
  ['retries a shared environment that failed before this plan started', 'failed', true],
  ['does not start another build of an environment already installing', 'installing', false],
  ['leaves a ready environment as it is', 'ready', false],
])('starting a plan %s', async (_, env, built) => {
  const { routes, envs, sites } = serve({ env })
  await routes.startStarter('picreation.local/turbo', {})
  expect(envs.install.mock.calls.length > 0).toBe(built)
  expect(envs.joinInstall.mock.calls).toEqual(env === 'installing' ? [['picreation.local', 'torch']] : [])
  expect(sites.downloadModel).toHaveBeenCalledExactlyOnceWith({ offer: 'offer-1', group: 'model-group' }, {})
})

it.each(['installing', 'ready'] as const)('uses the environment that became %s while the site answered', async (state) => {
  const { routes, envs } = serve({ env: 'absent' })
  const starting = routes.startStarter('picreation.local/turbo', {})
  envs.info.mockReturnValue({ plugin: 'picreation.local', id: 'torch', name: '运行环境', state, previous: false })
  await starting
  expect(envs.install).not.toHaveBeenCalled()
  expect(envs.joinInstall.mock.calls).toEqual(state === 'installing' ? [['picreation.local', 'torch']] : [])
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

it.each<[string, Principal, (clients: Clients) => void, boolean, string?]>([
  ['deletes the person’s own empty project once the page that asked has left and no other page is open', MEMBER, () => {}, true],
  ['keeps the empty project while another page has it open', MEMBER, (c) => void c.connect('other-tab', MEMBER), false],
  ['keeps an empty project shared with the person, which is its owner’s', { ...MEMBER, projectOwner: '阿明' }, () => {}, false],
  ['keeps an empty project where a paid request of the person’s is still open', MEMBER, () => {}, false, 'a'],
])('on a server, opening the sample from an empty 未命名项目 %s', async (_, principal, before, deleted, paying) => {
  const gateway = askedGateway()
  const clients = new Clients(
    () => {},
    () => {},
  )
  const leave = clients.connect('tab', principal)
  before(clients)
  const { routes } = serve({ gateway, clients, paying, sampleBoard: '/app/sample.picreation' })
  await routes.openSampleBoard(undefined, { principal, client: 'tab' })
  // Not while the page that asked is still there, waiting for the answer to go to the sample.
  expect(gateway.ask).not.toHaveBeenCalled()
  leave()
  expect(gateway.ask.mock.calls).toEqual(deleted ? [['removeEmpty', { account: 'a', dir: '/srv/people/a/projects/未命名项目' }]] : [])
})
