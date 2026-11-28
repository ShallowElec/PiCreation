import { totalmem } from 'node:os'
import type { Contribution } from '../shared/api'
import { countModels, cudaDevice, diskOf, fits } from '../firstRun'
import type { KernelParts } from '../parts'
import type { firstRunCalls } from '../shared/calls/firstRun'
import type { sitesCalls } from '../shared/calls/sites'
import type { StarterPlan } from '../shared/firstRun'
import type { SiteFileGroup } from '../shared/sites'
import { KernelError, type CallContext, type Handlers } from '../shared/rpc'

type SiteHandlers = Pick<Handlers<typeof sitesCalls>, 'siteOffer' | 'downloadModel'>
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
  }: Pick<KernelParts, 'library' | 'contributions' | 'logs'> & {
    gpuMonitor: Pick<KernelParts['gpuMonitor'], 'devices'>
    envs: Pick<KernelParts['envs'], 'info' | 'install'>
    network: Pick<KernelParts['network'], 'upstreamOf'>
  },
  sites: SiteHandlers,
  ramBytes: () => number = totalmem,
): Handlers<typeof firstRunCalls> {
  /**
   * The files of `plan` that `startStarter` queues: the group the site kit names after the model, which is the
   * repository's own diffusers folder; the others are folders inside it, each a model of its own.
   */
  async function queued(plan: Plan, ctx: CallContext): Promise<{ offer: string; group: SiteFileGroup }> {
    const { name, page } = plan.data
    const step = await sites.siteOffer(page, ctx)
    if (!('offer' in step)) throw new KernelError('unavailable', `没有读到「${name}」的文件，请检查网络后重试`)
    const { offer } = step
    const group = offer.groups.find((g) => g.name === offer.card.name)
    if (!group) throw new KernelError('unavailable', `「${name}」的页面上没有完整的 diffusers 模型文件夹`)
    return { offer: offer.id, group }
  }

  /** `plan` as the page shows it, with the size of what starting it queues, or why its files could not be read. */
  async function shown(plan: Plan, ctx: CallContext): Promise<StarterPlan> {
    const { plugin } = plan
    const { name, page, backend, env, vramGb, ramGb, licence, signIn } = plan.data
    const envBytes = contributions.get('pythonEnvs', plugin, env)?.data.bytes
    const engine = {
      plugin,
      env,
      name: contributions.get('backends', plugin, backend)?.data.name ?? backend,
      ...(envBytes !== undefined ? { bytes: envBytes } : {}),
    }
    const [files, upstream] = await Promise.all([
      // The map shows why, and the plan stays there to try again; a site that cannot be read is a state of the network.
      queued(plan, ctx).catch((error: unknown) => (error instanceof Error ? error : new Error(String(error)))),
      network.upstreamOf(page),
    ])
    const bytes = files instanceof Error ? undefined : files.group.size
    return {
      id: planId(plan),
      vramGb,
      ...(ramGb !== undefined ? { ramGb } : {}),
      licence,
      ...(signIn ? { signIn } : {}),
      engine,
      model: { name, page, ...(bytes !== undefined ? { bytes } : {}) },
      ...(upstream ? { upstream } : {}),
      ...(files instanceof Error ? { problem: files.message } : {}),
    }
  }

  return {
    async firstRun(ctx) {
      const gpu = cudaDevice(gpuMonitor.devices())
      const fitting = gpu
        ? contributions.list('starterPlans', { enabled: true }).filter((p) => fits(p.data, gpu.totalBytes, ramBytes()))
        : []
      const [plans, found, disk] = await Promise.all([
        Promise.all(fitting.map((p) => shown(p, ctx))),
        Promise.all(library.state().found.map(async (f) => ({ ...f, count: await countModels(f.path) }))),
        diskOf(library.dir),
      ])
      return {
        ...(gpu ? { gpu: { name: gpu.name, vramBytes: gpu.totalBytes } } : {}),
        plans,
        found,
        disk: { path: library.dir, ...disk },
      }
    },

    async startStarter(id, ctx) {
      const plan = contributions.list('starterPlans', { enabled: true }).find((p) => planId(p) === id)
      if (!plan) throw new KernelError('not-found', `没有叫 ${id} 的方案`)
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
      await sites.downloadModel({ offer, group: group.id }, ctx)
    },
  }
}
