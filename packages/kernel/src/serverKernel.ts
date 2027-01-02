import type { DownloadRequest } from '@picreation/plugin-api'
import { accountOf, namedAccount, OWNER } from './auth'
import { workerFfmpeg } from './film/ffmpeg'
import { bindCalls } from './routes'
import type { Principal } from './shared/auth'
import { ServerAdmin } from './serverAdmin'
import { CALLS, RPC_CALLS, type Session as SessionInfo } from './shared/api'
import type { FirstRunInfo } from './shared/firstRun'
import { KernelError, type BlockedCalls, type CallContext } from './shared/rpc'
import type { RequestedDownload } from './shared/calls/worker'
import { SERVER_MACHINE } from './shared/calls/machines'
import type { Kernel } from './kernel'
import { createProjectKernel, type ProjectOptions } from './projectKernel'
import { fixRoutes } from './routes/runtimes'

/** How long a person's download waits for the server's worker to answer before they hear it cannot be reached. */
const SERVER_REACH_MS = 60_000
const RUNTIMES_OWNED = '服务器的运行环境由所有者管理'
const refuse = (why: string) => () => Promise.reject(new KernelError('unavailable', why))
const BLOCKED = {
  machines: refuse('服务器由所有者管理'),
  materials: refuse('不支持：服务器上还不能使用素材库'),
  runtimes: refuse(RUNTIMES_OWNED),
}

/** Bind refusals like ordinary handlers so scope and argument checks still run first. */
function blockedHandlers() {
  type Block = keyof typeof BLOCKED
  type Refuse = (typeof BLOCKED)[Block]
  const groups: Record<Block, Record<string, Refuse>> = { machines: {}, materials: {}, runtimes: {} }
  for (const name of RPC_CALLS) {
    const { serverBlock } = CALLS[name]
    if (serverBlock) groups[serverBlock][name] = BLOCKED[serverBlock]
  }
  return groups as { [B in Block]: Record<keyof BlockedCalls<typeof CALLS, B>, Refuse> }
}
const refused = blockedHandlers()

/** A server uses its worker as its one machine. Only the gateway holds the worker's admin token. */
export function createServerKernel(options: ProjectOptions, clientOf: NonNullable<ProjectOptions['clientOf']>): Promise<Kernel> {
  return createProjectKernel(options, {
    restricted: RUNTIMES_OWNED,
    server: (emit, plugins) => ({
      url: clientOf.url,
      token: clientOf.token,
      changed: (info) => emit('server', info),
      // Told to every page, whoever they are: each runs what the kernel runs.
      plugins: async (list) => {
        if (await plugins.served(list)) emit('pluginsChanged', null)
      },
    }),
    connect({ dataDir, logs, backends, machines, asks, machineCredentials }) {
      const serverAdmin = clientOf.admin
        ? new ServerAdmin({
            link: clientOf.admin,
            staging: dataDir,
            machineCredentials,
            workerBackends: () => {
              const on = `@${SERVER_MACHINE}`
              const listed = backends.info(OWNER).backends.filter((b) => b.machine === SERVER_MACHINE)
              return new Set(listed.map((b) => b.id.slice(0, -on.length)))
            },
            ask: (request) => asks.ask(request),
            log: (message) => logs.add('kernel', 'warn', message),
          })
        : null
      /** Where a model download goes on a kernel that runs on a server's worker: to the worker, for the person who asked. */
      const serverDownload = async (request: DownloadRequest, ctx: CallContext) => {
        const { principal } = ctx
        // The owner's, from their page or their browser extension, starts at once, made as the worker's admin by the
        // gateway; anyone else's waits for the owner unless they let it.
        if (serverAdmin && (principal?.scopes.includes('admin') || principal?.serverOwner))
          return { id: await serverAdmin.ownersDownload(request, ctx), requested: false }
        const server = machines.machine(SERVER_MACHINE)
        const client = await server.reach(AbortSignal.timeout(SERVER_REACH_MS))
        const id = await server.startDownload(client, request, namedAccount(principal))
        const asked = id !== null && (await client.call<RequestedDownload[]>('downloadsRequested', [])).some((r) => r.id === id)
        return { id, requested: asked }
      }
      const serverLibrary = async (item: string, backend: string, principal: Principal | undefined) => {
        // A backend of this kernel's own, a cloud provider's, has no library on the worker.
        if (!backend.endsWith(`@${SERVER_MACHINE}`)) throw new KernelError('forbidden', '只能请求下载服务器上引擎的模型')
        const server = machines.machine(SERVER_MACHINE)
        const client = await server.reach(AbortSignal.timeout(SERVER_REACH_MS))
        await server.requestLibraryItem(client, backend.slice(0, -`@${SERVER_MACHINE}`.length), item, namedAccount(principal))
      }
      const serverCancel = async (
        call: 'cancelDownload' | 'cancelSoonDownload' | 'undoCancelSoonDownload',
        id: string,
        principal: Principal | undefined,
      ) => {
        // Checked here as well as by the worker, which knows only this kernel's accounts: a project shared with several
        // people is one kernel, and one person's download is not another's to cancel.
        const account = accountOf(principal)
        const view = machines.server()?.view
        const theirs =
          view?.requests.some((r) => r.id === id && r.account.id === account) ||
          view?.downloads.some((d) => d.id === id && d.mine?.account === account)
        if (!theirs) throw new KernelError('not-found', '没有这个下载')
        await machines.machine(SERVER_MACHINE).downloadCall(call, id)
      }
      return {
        serverAdmin,
        serverDownload,
        serverLibrary,
        serverCancel,
        ffmpeg: workerFfmpeg((signal) => machines.machine(SERVER_MACHINE).reach(signal), logs),
        runtimes: (parts) => ({ ...fixRoutes(parts), ...refused.runtimes }),
        bind(handlers, personal) {
          const { calls, dispatch: answerHere } = bindCalls(CALLS, { ...handlers, ...refused.machines, ...refused.materials })
          // An owner's calls on the server's machine are its worker's to answer, as is what their page starts from of it.
          const dispatch = serverAdmin
            ? async (name: string, args: unknown, ctx: CallContext): Promise<unknown> => {
                const forwarded = serverAdmin.forwarded(name, args, ctx)
                if (forwarded && name === 'firstRun') return serverAdmin.firstRun(answerHere(name, args, ctx) as Promise<FirstRunInfo>, ctx)
                if (forwarded && name === 'queryModels') return serverAdmin.models(args, handlers.queryModels, ctx)
                if (forwarded && name === 'favouriteModels') return serverAdmin.favourite(args, handlers.favouriteModels, ctx)
                if (forwarded)
                  return forwarded.name === 'downloadsApprove'
                    ? serverAdmin.approve(forwarded.args[0], ctx)
                    : serverAdmin.call(forwarded.name, forwarded.args, ctx)
                const answer = await answerHere(name, args, ctx)
                if (name !== 'session') return answer
                const started = await serverAdmin.session(answer as SessionInfo, ctx)
                // The worker's plugins carry its own account's keys; a person sees theirs, as their stream shows them.
                return { ...started, plugins: personal('plugins', started.plugins, { principal: ctx.principal, client: ctx.client }) }
              }
            : answerHere
          return { calls, dispatch }
        },
      }
    },
  })
}
