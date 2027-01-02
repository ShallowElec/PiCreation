import { join } from 'node:path'
import { accountOf, OWNER } from './auth'
import { FileStore } from './fileStore'
import { ImageFormats } from './imageFormats'
import { personalCredentials } from './pluginManager'
import { bindCalls } from './routes'
import type { BackendInfo, Events } from './shared/api'
import {
  atMostEvery,
  idsKey,
  listedByWorker,
  personPlugins,
  serverViews,
  sweepTakeovers,
  workerDispatch,
  workerNaming,
  workerRoutes,
  viewerOf,
} from './worker'
import { CarriedModels, carriedTo } from './workerCarried'
import { WorkerClients } from './workerClients'
import { WorkerJobs } from './workerJobs'
import { DownloadRequests } from './workerRequests'
import { GpuRate } from './workerRate'
import { WorkerUsage } from './workerUsage'
import { haltMachine, IdleShutdown, underway } from './idleShutdown'
import { workerCalls } from './shared/calls/worker'
import type { KernelOptions, WorkerKernel } from './kernel'
import { createRuntime } from './kernelRuntime'
import { pluginsFor } from './personal'
import { workerMachineRoutes } from './routes/workerMachine'

/** How often a worker removes what it keeps no longer: acknowledged jobs, files no job names, puts left half done. */
const SWEEP_MS = 60 * 60 * 1000
/** How often, in ms, a worker tells its clients what its people see of it, at most. */
const SERVER_EVERY_MS = 1000
/** A worker owns its engines and journal. It opens no project and serves no project routes. */
export async function createWorker(options: Extract<KernelOptions, { worker: true }>): Promise<WorkerKernel> {
  let revision = 0
  const runtime = await createRuntime(options, {
    worker: {
      naming: workerNaming(await idsKey(options.dataDir)),
      activity: () => idle.activity(),
      gpuChanged: () => jobs.gpuChanged(),
      changed: () => serverNews.changed(),
    },
    backendChanged(info) {
      emit('backend', catalogue(info, ++revision))
      serverNews.changed()
      tellPersons()
      jobs.offersChanged()
    },
    pluginsChanged(info) {
      emit('plugins', info)
      tellPersons()
    },
    silent: (reason) => jobs.unanswered(reason),
  })
  const { services, requests, shown } = runtime
  const {
    version,
    dataDir,
    diskFloor,
    emit,
    prefs,
    logs,
    components,
    backends,
    downloads,
    library,
    queue,
    plugins,
    updates,
    contributions,
    principals,
  } = services
  const { gpu, envs, gpuMonitor, gpuArbiter } = runtime.compute!
  const catalogue = (info: BackendInfo, at: number) => listedByWorker(info, library.list(), shown, at, (entry) => library.hashing(entry))
  const pluginViews = {
    credentials: (plugin: string, account: string) => plugins.credentialsInfo(plugin, account),
    personal: (plugin: string) => personalCredentials(plugin, contributions, backends),
  }
  /** The plugins a worker lists for the kernels on its server (`personPlugins`). */
  const personsNow = () =>
    personPlugins({ plugins: plugins.info().plugins, contributions, backends, settings: (id) => prefs.value.plugins?.[id] ?? {} })
  /** What a worker last told its clients it lists for them, but for the backends' catalogs, which change often. */
  let toldPersons = ''
  /** After a change the kernels on this server ask again for their plugins. */
  const tellPersons = () => {
    const now = JSON.stringify(personsNow().map(({ catalogs: _catalogs, ...plugin }) => plugin))
    if (now === toldPersons) return
    toldPersons = now
    emit('pluginsChanged', null)
  }
  const files = new FileStore(join(dataDir, 'store'), () => idle.activity())
  const usage = new WorkerUsage(join(dataDir, 'usage.jsonl'), (what, error) => logs.failed(what, error))
  // Its clients read the rate again with the server's state, which they ask for when told it changed.
  const gpuRate = new GpuRate(join(dataDir, 'gpu-rate.json'), () => serverNews.changed())
  const workerClients = new WorkerClients(dataDir)
  // Its clients ask again what their people asked for once told the server's state changed.
  const requested = new DownloadRequests(join(dataDir, 'download-requests.json'), () => serverNews.changed())
  // Its clients hear the backends again once someone brings a model, or the owner decides on one, as it is listed anew to each.
  const carriedModels = new CarriedModels(join(dataDir, 'carried-models.json'), () =>
    emit('backend', catalogue(backends.info(OWNER), ++revision)),
  )
  const jobs = new WorkerJobs({
    dir: join(dataDir, 'jobs'),
    store: files,
    run: (backend, request, call, take) => backends.run(backend, request, call, take),
    // The owner's own jobs, the admin's, run any model; a kernel client's as the owner decided on its workflow.
    refused: (backend, model, account) => (account.id === OWNER ? undefined : carriedModels.refusal(backend, model)),
    pluginOf: (backend) => backends.pluginOf(backend),
    processorOnly: (backend, model) => backends.processorOnly(backend, model),
    turn: () => gpuArbiter.holders().find((holder) => holder.busy)?.plugin,
    now: Date.now,
    log: (message) => logs.add('kernel', 'warn', message),
    failed: (what, error) => logs.failed(what, error),
    told: shown,
    activity: () => {
      idle.activity()
      serverNews.changed()
    },
    ended: (line) => usage.record(line),
  })
  const idle = new IdleShutdown({
    file: join(dataDir, 'idle.json'),
    busy: () =>
      underway({
        jobs: jobs.busy(),
        uploads: files.putting,
        downloads: queue.list(),
        components: components.list(),
        envs: envs.list(),
      }),
    now: Date.now,
    ...(options.noHalt
      ? {}
      : {
          // Tests and the E2E run workers with the fake backend on the developer's own computer, which must stay on.
          halt: options.fakeBackend ? async () => logs.add('kernel', 'info', 'a test worker does not shut its computer down') : haltMachine,
        }),
    changed: (state) => emit('idle', state),
    log: (message) => logs.add('kernel', 'info', message),
  })
  const formats = new ImageFormats({
    contributions,
    invoke: (plugin, target, method, args) => plugins.invoke(plugin, target, method, args),
    warn: (message) => logs.add('kernel', 'warn', message),
    requests,
  })
  // What the people using a worker see of it, which every client hears as it changes, and each asks for with its own
  // accounts' places in line.
  const servedViews = serverViews({
    dataDir,
    gpus: () => gpuMonitor.state().devices.map((d) => d.name),
    jobs,
    queue,
    requests: requested,
    library,
    engines: () => ({ backends: backends.info(OWNER).backends, envs: envs.list() }),
  })
  const serverNews = atMostEvery(
    SERVER_EVERY_MS,
    async () => emit('server', { online: true, view: await servedViews.view(() => false) }),
    (error) =>
      logs.add(
        'kernel',
        'warn',
        `could not tell the clients the server's state: ${error instanceof Error ? error.message : String(error)}`,
      ),
  )
  const machine = workerMachineRoutes({ ...services, envs, gpuMonitor, gpuArbiter, sampleBoard: options.sampleBoard })
  const dispatch = workerDispatch(
    bindCalls(
      workerCalls,
      workerRoutes({
        version,
        dataDir,
        gpu,
        components,
        files,
        jobs,
        backends,
        checks: join(requests.root, 'check'),
        library,
        queue,
        idle,
        clients: workerClients,
        requests: requested,
        usage,
        rate: gpuRate,
        views: servedViews,
        persons: personsNow,
        floor: diskFloor,
        told: shown,
        importers: {
          list: () => {
            const own = new Set(
              personsNow()
                .filter((p) => !p.sheetsOnly)
                .map((p) => p.id),
            )
            return contributions
              .list('importers', { enabled: true })
              .filter((i) => !own.has(i.plugin))
              .map(({ plugin, id, data: { name, mime, order } }) => ({
                plugin,
                id,
                name,
                mime,
                ...(order === undefined ? {} : { order }),
              }))
          },
          read: (plugin, importer, file, name, mime) => formats.readCopy(plugin, importer, file, name, mime),
        },
        carried: carriedModels,
        restartEngine: () => plugins.restartSilent(),
        state: () => ({
          backend: catalogue(backends.info(OWNER), revision),
          models: { ...library.state(), updates: updates.current() },
          downloads: downloads(),
          components: components.list(),
          envs: envs.list(),
          gpu: gpuMonitor.state(),
          plugins: plugins.info(),
          idle: idle.state(),
          unanswered: jobs.held(),
        }),
      }),
    ).dispatch,
    machine.dispatch,
    { clients: workerClients, queue, requests: requested, files, views: servedViews, carried: carriedModels },
  )
  await runtime.prepare()
  await runtime.load()
  const launch = await runtime.discover()
  updates.start()
  launch()
  await idle.load()
  await usage.load()
  await gpuRate.load()
  await requested.load()
  await carriedModels.load()
  // Its queued jobs wait for their backends to start.
  await jobs.open()
  const sweep = () =>
    Promise.all([jobs.sweep(), sweepTakeovers(dataDir)]).catch((error: unknown) =>
      logs.add('kernel', 'warn', `could not remove a worker's old files: ${error instanceof Error ? error.message : String(error)}`),
    )
  void sweep()
  const sweeping = setInterval(() => void sweep(), SWEEP_MS).unref()
  return {
    ...runtime.common,
    files,
    jobs,
    workerClients,
    dispatch,
    authenticate: (token) => principals.verify(token) ?? workerClients.verify(token),
    personal(channel, payload, hearer) {
      // A client is listed only the models carried by accounts it can name.
      if (channel === 'backend')
        return carriedTo(payload as BackendInfo, carriedModels, viewerOf(workerClients, hearer.principal)) as typeof payload
      if (channel === 'plugins' && hearer.principal && !hearer.principal.scopes.includes('admin'))
        return pluginsFor(pluginViews, payload as Events['plugins'], hearer, accountOf(hearer.principal)) as typeof payload
      return payload
    },
    async close(next = () => undefined) {
      const { part, finish } = runtime.stopping(next)
      // Before the plugins stop, so the jobs they were running are found interrupted at the next start, not failed.
      const recorded = jobs.close()
      idle.close()
      serverNews.stop()
      clearInterval(sweeping)
      runtime.stopMonitoring()
      await part('the plugins and their programs', plugins.stop())
      await part('the journals of the jobs', recorded)
      // The jobs they ran have ended by now.
      await part('the GPU time of the jobs', usage.saved())
      await finish()
    },
  }
}
