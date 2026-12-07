import { totalmem } from 'node:os'
import type { Contribution } from '../shared/api'
import { accountOf } from '../auth'
import { countModels, cudaDevice, diskOf, fits } from '../firstRun'
import type { KernelParts } from '../parts'
import type { bundleCalls } from '../shared/calls/bundle'
import type { firstRunCalls } from '../shared/calls/firstRun'
import type { sitesCalls } from '../shared/calls/sites'
import type { StarterPlan } from '../shared/firstRun'
import type { SiteFileGroup } from '../shared/sites'
import { KernelError, type CallContext, type Handlers } from '../shared/rpc'

type SiteHandlers = Pick<Handlers<typeof sitesCalls>, 'siteOffer' | 'downloadModel'>
type BundleHandlers = Pick<Handlers<typeof bundleCalls>, 'importProject'>
type Plan = Contribution<'starterPlans'>

const planId = (plan: Plan) => `${plan.plugin}/${plan.id}`

export function firstRunRoutes(
  {
    library,
    gpuMonitor,
    contributions,
    envs,
    network,
    logs,
    persons,
    workspace,
    sampleBoard,
  }: Pick<KernelParts, 'library' | 'contributions' | 'logs'> & {
    persons: Pick<KernelParts['persons'], 'get'>
    workspace: Pick<KernelParts['workspace'], 'projects'>
    gpuMonitor: Pick<KernelParts['gpuMonitor'], 'devices'>
    envs: Pick<KernelParts['envs'], 'info' | 'install'>
    network: Pick<KernelParts['network'], 'upstreamOf'>
    /** The project bundle of the sample board the app came with; see KernelOptions. */
    sampleBoard?: string | undefined
  },
  calls: SiteHandlers & BundleHandlers,
  ramBytes: () => number = totalmem,
): Handlers<typeof firstRunCalls> {
  /**
   * The files of `plan` that `startStarter` queues: the group the site kit names after the model, which is the
   * repository's own diffusers folder; the others are folders inside it, each a model of its own.
   */
  async function queued(plan: Plan, ctx: CallContext): Promise<{ offer: string; group: SiteFileGroup }> {
    const { name, page } = plan.data
    const step = await calls.siteOffer(page, ctx)
    if (!('offer' in step)) throw new KernelError('unavailable', `没有读到「${name}」的文件，请检查网络后重试`)
    const { offer } = step
    const group = offer.groups.find((g) => g.name === offer.card.name)
    if (!group) throw new KernelError('unavailable', `「${name}」的页面上没有完整的 diffusers 模型文件夹`)
    return { offer: offer.id, group }
  }

  /** `plan` as the page shows it. */
  async function shown(plan: Plan): Promise<StarterPlan> {
    const { plugin } = plan
    const { name, page, backend, env, vramGb, ramGb, licence, signIn } = plan.data
    const envBytes = contributions.get('pythonEnvs', plugin, env)?.data.bytes
    const upstream = await network.upstreamOf(page)
    return {
      id: planId(plan),
      vramGb,
      ...(ramGb !== undefined ? { ramGb } : {}),
      licence,
      ...(signIn ? { signIn } : {}),
      engine: {
        plugin,
        env,
        name: contributions.get('backends', plugin, backend)?.data.name ?? backend,
        ...(envBytes !== undefined ? { bytes: envBytes } : {}),
      },
      model: { name, page },
      ...(upstream ? { upstream } : {}),
    }
  }

  /** The enabled plan `id`. */
  function planOf(id: string): Plan {
    const plan = contributions.list('starterPlans', { enabled: true }).find((p) => planId(p) === id)
    if (!plan) throw new KernelError('not-found', `没有叫 ${id} 的方案`)
    return plan
  }

  return {
    async firstRun(ctx) {
      const gpu = cudaDevice(gpuMonitor.devices())
      const fitting = gpu
        ? contributions.list('starterPlans', { enabled: true }).filter((p) => fits(p.data, gpu.totalBytes, ramBytes()))
        : []
      const account = accountOf(ctx.principal)
      const [plans, found, disk, projectsDisk] = await Promise.all([
        Promise.all(fitting.map(shown)),
        Promise.all(library.state().found.map(async (f) => ({ ...f, count: await countModels(f.path) }))),
        diskOf(library.dir),
        diskOf(persons.get(account).projects ?? workspace.projects),
      ])
      return {
        ...(gpu ? { gpu: { name: gpu.name, vramBytes: gpu.totalBytes } } : {}),
        plans,
        found,
        disk: { path: library.dir, ...disk },
        projectsDisk,
        sampleBoard: sampleBoard !== undefined,
      }
    },

    async starterSize(id, ctx) {
      const { size } = (await queued(planOf(id), ctx)).group
      return size !== undefined ? { bytes: size } : {}
    },

    async startStarter(id, ctx) {
      const plan = planOf(id)
      const { plugin } = plan
      const { env } = plan.data
      const engine = envs.info(plugin, env)
      if (!engine) throw new KernelError('unavailable', `「${plan.data.name}」的运行环境没有声明`)
      // Read before anything starts, so a site that cannot be read leaves nothing half begun.
      const { offer, group } = await queued(plan, ctx)
      // The build takes minutes and says how it went in the environments' state, which the map shows.
      if (engine.state !== 'ready')
        void envs
          .install(plugin, env)
          .catch((error: unknown) => logs.add('kernel', 'warn', `could not build ${plugin}/${env}: ${String(error)}`))
      await calls.downloadModel({ offer, group: group.id }, ctx)
    },

    async openSampleBoard(ctx) {
      if (sampleBoard === undefined) throw new KernelError('unavailable', '这个版本没有附带示例画板')
      // Unpacked as any project file is, into a folder of its own that never lands on one already there.
      return calls.importProject({ path: sampleBoard }, ctx)
    },
  }
}
