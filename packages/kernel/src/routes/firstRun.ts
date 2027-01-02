import { totalmem } from 'node:os'
import type { Contribution, ImportReport } from '../shared/api'
import { accountOf } from '../auth'
import { countModels, cudaDevice, diskOf, fits } from '../firstRun'
import type { Clients } from '../clients'
import type { KernelParts, LocalCompute } from '../parts'
import type { firstRunCalls } from '../shared/calls/firstRun'
import { UNTITLED } from '../shared/calls/project'
import type { StarterSites } from './sites'
import type { StarterPlan } from '../shared/firstRun'
import { modelRepo, modelSheet } from '../shared/modelSheets'
import type { SiteFileGroup } from '../shared/sites'
import { KernelError, type CallContext, type Handlers, type WorkerCalls } from '../shared/rpc'

/** Unpacks and opens the bundle at a path the kernel was given, which is not the caller's to be jailed to (`unpackProject`). */
type Unpack = { unpack: (archive: string, by: CallContext) => Promise<ImportReport> }
type Plan = Contribution<'starterPlans'>

const planId = (plan: Plan) => `${plan.plugin}/${plan.id}`

type MachineParts = Pick<KernelParts, 'library' | 'contributions' | 'logs'> & {
  gpuMonitor?: Pick<LocalCompute['gpuMonitor'], 'devices'>
  envs?: Pick<LocalCompute['envs'], 'info' | 'install' | 'joinInstall'>
  network: Pick<KernelParts['network'], 'upstreamOf'>
  queue: Pick<KernelParts['queue'], 'forStarter'>
  /** The project bundle of the sample board the app came with; see KernelOptions. */
  sampleBoard?: string | undefined
}

export function machineFirstRunRoutes(
  { library, gpuMonitor, contributions, envs, network, queue, logs, sampleBoard }: MachineParts,
  calls: StarterSites,
  ramBytes: () => number = totalmem,
): Handlers<WorkerCalls<typeof firstRunCalls>> {
  /**
   * The files of `plan` that `startStarter` queues: the group the site kit names after the model, which is the
   * repository's own diffusers folder; the others are folders inside it, each a model of its own.
   */
  async function queued(plan: Plan, ctx: CallContext): Promise<{ offer: string; group: SiteFileGroup }> {
    const { name, page } = plan.data
    const step = await calls.siteOffer(page, ctx)
    if (!('offer' in step)) throw new KernelError('unavailable', `无法读取「${name}」的文件：检查网络后重试`)
    const { offer } = step
    const group = offer.groups.find((g) => g.name === offer.card.name)
    if (!group) throw new KernelError('unavailable', `「${name}」的页面上没有完整的 diffusers 模型文件夹`)
    return { offer: offer.id, group }
  }

  /** `plan` as the page shows it. */
  async function shown(plan: Plan): Promise<StarterPlan> {
    const { plugin } = plan
    const { name, page, backend, env, vramGb, ramGb, licence, signIn, family } = plan.data
    const repo = modelRepo({ source: { page } })
    const sheets = contributions.list('modelSheets', { enabled: true })
    const promptLanguages =
      (repo && modelSheet(sheets, { repo })?.data.promptLanguages) ??
      (family && modelSheet(sheets, { family })?.data.promptLanguages) ??
      (family && contributions.list('modelFamilies', { enabled: true }).findLast((m) => m.id === family)?.data.promptLanguages)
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
        backend,
        env,
        name: contributions.get('backends', plugin, backend)?.data.name ?? backend,
        ...(envBytes !== undefined ? { bytes: envBytes } : {}),
      },
      model: { name, page, ...(promptLanguages && { promptLanguages }) },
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
    async firstRun() {
      const gpu = cudaDevice(gpuMonitor?.devices() ?? [])
      const fitting = gpu
        ? contributions.list('starterPlans', { enabled: true }).filter((p) => fits(p.data, gpu.totalBytes, ramBytes()))
        : []
      const [plans, found, disk] = await Promise.all([
        Promise.all(fitting.map(shown)),
        Promise.all(library.state().found.map(async (f) => ({ ...f, count: await countModels(f.path) }))),
        diskOf(library.dir),
      ])
      return {
        ...(gpu ? { gpu: { name: gpu.name, vramBytes: gpu.totalBytes } } : {}),
        plans,
        found,
        disk: { path: library.dir, ...disk },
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
      // Read before anything starts. The environment may have changed while the site was answering.
      const { offer, group } = await queued(plan, ctx)
      const engine = envs?.info(plugin, env)
      if (!envs || !engine) throw new KernelError('unavailable', `「${plan.data.name}」的运行环境没有声明`)
      // The build takes minutes. A second caller shares it, so cancelling the first must not stop it.
      if (engine.state === 'installing') envs.joinInstall(plugin, env)
      else if (engine.state !== 'ready')
        void envs
          .install(plugin, env)
          .catch((error: unknown) => logs.add('kernel', 'warn', `could not build ${plugin}/${env}: ${String(error)}`))
      const files = await calls.downloadModel({ offer, group: group.id }, ctx)
      queue.forStarter(files.queued, id)
    },
  }
}

export function firstRunRoutes(
  parts: MachineParts &
    Pick<KernelParts, 'current' | 'gateway'> & {
      projects: Pick<KernelParts['projects'], 'isOpen' | 'removeEmpty'>
      clients: Pick<Clients, 'present' | 'whenLeft'>
    },
  calls: StarterSites & Unpack,
  ramBytes?: () => number,
): Handlers<typeof firstRunCalls> {
  const { sampleBoard, projects, current, gateway, clients, logs } = parts
  return {
    ...machineFirstRunRoutes(parts, calls, ramBytes),
    async openSampleBoard(keep, ctx) {
      if (sampleBoard === undefined) throw new KernelError('unavailable', '这个版本没有附带示例项目')
      // A project made only to start in, still empty and never named, would stay in the library as one more to tell
      // apart from the sample, and in the trash as one more to bring back by mistake; with nothing in it, it goes. What a
      // picture deleted since may still get from its platform, or may have cost, is something in it.
      const s = current()
      const account = accountOf(ctx.principal)
      const empty = Object.keys(s.bus.document.nodes).length === 0 && s.openRequests(account).length === 0
      const left = !keep && UNTITLED.test(s.project.name) && empty ? s.project.dir : null
      // Unpacked as any project file is, into a folder of its own that never lands on one already there. Not through
      // `importProject`, which keeps a person on a server to their own folder: the app's board is outside every one.
      const report = await calls.unpack(sampleBoard, ctx)
      const failed = (error: unknown) => logs.add('kernel', 'warn', `could not delete the empty project ${left}: ${String(error)}`)
      // The sample is open by now, which a project left behind does not undo.
      if (left !== null && !(await projects.isOpen(left))) await projects.removeEmpty(left, account).catch(failed)
      // On a server the sample opens in a page of its own, and the empty project stays open here until the page that
      // asked goes there. Only then, with no page of anyone's left on it, is the gateway asked to delete it, which
      // stops this kernel first; one shared with them is another's to keep.
      else if (left !== null && gateway && ctx.client !== undefined && ctx.principal?.projectOwner === undefined)
        clients.whenLeft(ctx.client, () => {
          if (!clients.present()) void gateway.ask('removeEmpty', { account, dir: left }).catch(failed)
        })
      return { ...report, sample: true }
    },
  }
}
