import { countModels, diskOf, findServers, plansFor, STARTER_PLANS } from '../firstRun'
import type { KernelParts } from '../parts'
import type { firstRunCalls } from '../shared/calls/firstRun'
import type { sitesCalls } from '../shared/calls/sites'
import { KernelError, type Handlers } from '../shared/rpc'

type SiteHandlers = Pick<Handlers<typeof sitesCalls>, 'siteOffer' | 'downloadModel'>

export function firstRunRoutes(
  { library, gpuMonitor, backends, envs, logs }: KernelParts,
  sites: SiteHandlers,
): Handlers<typeof firstRunCalls> {
  return {
    async firstRun() {
      const vram = Math.max(0, ...gpuMonitor.state().devices.map((d) => d.totalBytes)) || undefined
      // A server is of use only through a backend that talks to it.
      const declared = new Set(backends.info().backends.map((b) => b.id))
      const [found, servers, disk] = await Promise.all([
        Promise.all(library.state().found.map(async (f) => ({ ...f, count: await countModels(f.path) }))),
        findServers(),
        diskOf(library.dir),
      ])
      return {
        plans: plansFor(vram),
        found,
        servers: servers.filter((s) => declared.has(s.backend)),
        disk: { path: library.dir, ...disk },
      }
    },

    async startStarter(id, ctx) {
      const plan = STARTER_PLANS.find((p) => p.id === id)
      if (!plan) throw new KernelError('not-found', `没有叫 ${id} 的方案`)
      const { plugin, env, name } = plan.engine
      const engine = envs.info(plugin, env)
      if (!engine) throw new KernelError('unavailable', `「${name}」的插件没有安装或已关闭`)
      // The build takes minutes and says how it went in the environments' state, which the page shows.
      if (engine.state !== 'ready')
        void envs
          .install(plugin, env)
          .catch((error: unknown) => logs.add('kernel', 'warn', `could not build ${plugin}/${env}: ${String(error)}`))
      const step = await sites.siteOffer(plan.model.page, ctx)
      if (!('offer' in step)) throw new KernelError('unavailable', `没有读到「${plan.model.name}」的文件，请检查网络后重试`)
      const { offer } = step
      // The repository's own diffusers folder is the group named after the model; others are folders inside it.
      const group = offer.groups.find((g) => g.name === offer.card.name) ?? offer.groups[0]
      if (!group) throw new KernelError('unavailable', `「${plan.model.name}」的页面上没有可下载的模型文件夹`)
      await sites.downloadModel({ offer: offer.id, group: group.id }, ctx)
    },
  }
}
