import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { OWNER } from './auth'
import { bringsSource, changesSource } from './carried'
import { gpuRunner } from './gpu/fixes'
import { KeptRuns } from './keptRuns'
import { LEDGER, Ledger } from './ledger'
import type { KernelParts } from './parts'
import { Project } from './project'
import { laneAt } from './runs'
import { Session } from './session'
import { readImage } from './shared/image'
import { newPictureRecipe } from './shared/standing'

/**
 * Opens the project in `dir` and the runs kept from its last time, and returns how to start it as a session wired to
 * the kernel's backends, log and events. The caller closes its current session between the two, reading which one that
 * is only then: a project that cannot open leaves it be, and a switch that finished opening meanwhile has its session
 * closed rather than left running. The ledger is read only at the start, so when the project is the one that was open,
 * it holds what that session's runs spent as they stopped.
 */
export async function openSession(parts: KernelParts, dir: string, name: string): Promise<() => Promise<Session>> {
  const { dataDir, version, logs, persons } = parts
  const project = await Project.open(dir, name, version, (message) => logs.add('kernel', 'warn', message))
  const keptFile = KeptRuns.fileOf(dataDir, dir)
  await mkdir(dirname(keptFile), { recursive: true })
  const kept = await KeptRuns.open(keptFile, (error) =>
    logs.add('kernel', 'warn', `gave up the runs kept for ${dir}: ${error instanceof Error ? error.message : String(error)}`),
  )
  // A kept run goes on where its person chose to run its model, which a server's gateway keeps: had it been picked up
  // before they were read, it would go where no one chose. One who cannot be read, as no longer let into the project,
  // has their runs fail as anyone's with no choice would, and the project opens for the others.
  const accounts = new Set(kept.list().flatMap((run) => run.origin?.account ?? []))
  await Promise.all(
    [...accounts].map((account) =>
      persons
        .load(account)
        .catch((error: unknown) =>
          logs.add(
            'kernel',
            'warn',
            `could not read the choices of ${account} for their kept runs: ${error instanceof Error ? error.message : String(error)}`,
          ),
        ),
    ),
  )
  return async () => start(parts, project, kept, await Ledger.open(join(dir, LEDGER), (message) => logs.add('kernel', 'warn', message)))
}

function start(parts: KernelParts, project: Project, kept: KeptRuns, ledger: Ledger): Session {
  const { backends, formats, logs, emit, version } = parts
  /** The pictures whose failure is in the log already, so each failure is logged once. */
  let failed = new Set<string>()
  let saving: ReturnType<typeof parts.feedback.kernel>
  let generating = new Map<string, ReturnType<typeof parts.feedback.kernel>>()
  /** While `resume` runs: the failures it lists again were logged when they happened, before the restart. */
  let resuming = false
  /**
   * Model `id` as `account` sees it, with the backend it runs on first; a run kept from before its model's id changed
   * names it by the id it had.
   */
  const placed = (id: string, account: string | undefined) => {
    const info = backends.info(account)
    const now = backends.current('model', id) ?? id
    const model = info.models.find((m) => m.id === now)
    return model && { model, backend: info.backends.find((b) => b.id === model.backend) }
  }
  const session: Session = new Session(
    project,
    {
      runner: (assetPath) =>
        gpuRunner(backends.runner(assetPath), {
          model: (id, account) => {
            const found = placed(id, account)
            if (!found) return undefined
            const { model, backend } = found
            return {
              cloud: !!backend?.cloud,
              ...(backend?.machine ? { machine: backend.machine } : {}),
              ...(model.limits ? { limits: model.limits } : {}),
            }
          },
          settings: (plugin) => parts.plugins.settingsOf(plugin),
          gpu: () => parts.gpuMonitor.state(),
        }),
      queryCancellation: (backend, plugin, reference, account) => backends.queryCancellation(backend, plugin, reference, account),
      current: (kind, id) => backends.current(kind, id),
      starting: () => backends.starting(),
      check: (job, assetPath) => backends.check(job, assetPath),
      priced: (job) => backends.priced(job),
      blocked: (recipe, account) => backends.blocked(recipe, account),
      offering: (account) => backends.info(account),
      laneOf: (model, account) => laneAt(placed(model, account)?.backend),
      steps: parts.steps,
      // A selection answers the page's call; nothing cancels it, and it reports no progress.
      task: (call, dir) => backends.task(call, dir, new AbortController().signal, () => undefined),
      checkTask: (call) => backends.checkTask(call),
      // The bus's commands name no person, so a picture made without a recipe takes the owner's defaults.
      newRecipe: () => newPictureRecipe(parts.settings(OWNER), backends.info(OWNER)),
      provenance: (job) => {
        const made = backends.provenance(job)
        return made && { app: version, ...made }
      },
      // When a model was last used only sorts the 模型库, which a run must not fail over.
      used: (job) =>
        void parts.library
          .used(backends.uses(job))
          .catch((error: unknown) => logs.add('kernel', 'warn', `could not record which models a run used: ${String(error)}`)),
      pipeline: (job, assetPath) => backends.pipeline(job, assetPath),
      // A picture that was made, and maybe paid for, is kept without its recipe rather than lost; the log says why.
      embed: (file, mime, meta) =>
        formats
          .embedFile(file, mime, meta)
          .catch((error: unknown) =>
            logs.add('kernel', 'warn', `kept a picture without its recipe: ${error instanceof Error ? error.message : String(error)}`),
          ),
    },
    {
      update: (update) => {
        emit('update', update)
        // A card pasted, or brought back by an undo, may carry a model a backend here lacks, read for the person who did.
        if (update.broadcast.changes.some(bringsSource)) void parts.carried.ensure(parts.personAt(update.broadcast.actor))
        // Who is offered a model someone brought follows the files the project carries.
        if (update.broadcast.changes.some(changesSource)) backends.refresh()
      },
      runs: (runs) => {
        const active = new Map<string, ReturnType<typeof parts.feedback.kernel>>()
        for (const r of runs) {
          if (r.state === 'running') active.set(r.node, generating.has(r.node) ? generating.get(r.node) : parts.feedback.kernel())
          // A run the app was closed on did not fail.
          if (r.state !== 'failed' || r.interrupted || resuming || failed.has(r.node)) continue
          // Expected input refusals, cancellation and restored failures carry no new fault evidence.
          if (r.code && ['cuda', 'io', 'exited', 'encode', 'no_gpu', 'out_of_memory', 'engine_error'].includes(r.code))
            generating.get(r.node)?.record('generation_failed')
          const picture = readImage(session.bus.document.nodes[r.node])?.name || r.node
          // The panel shows it, in the words the card uses.
          logs.add('kernel', 'error', `「${picture}」生成失败：${r.message}`)
        }
        generating = active
        failed = new Set(runs.flatMap((r) => (r.state === 'failed' ? [r.node] : [])))
        emit('runs', runs)
      },
      // As the owner sees them, which the person channel turns into each hearer's own (`personal.ts`).
      cancellations: () => emit('cancellations', session.cancellations(OWNER)),
      llmSpent: () => emit('llmSpent', parts.spend.outsideRuns(OWNER, session)),
      spent: () => emit('spent', parts.spend.spent(OWNER, session)),
      save: (state) => {
        if (state.state === 'saving') saving = parts.feedback.kernel()
        if (state.state === 'failed') saving?.record('save_failed')
        if (state.state !== 'saving') saving = undefined
        emit('save', state)
      },
      error: (error) => {
        logs.add('kernel', 'error', `could not save the project: ${error instanceof Error ? error.message : String(error)}`)
        emit('error', `项目保存失败：${error instanceof Error ? error.message : String(error)}`)
      },
    },
    randomUUID,
    kept,
    parts.grants,
    parts.nodeTypes,
    ledger,
    parts.accountNeeded,
  )
  session.films.listen((job) => emit('filmJob', job))
  resuming = true
  session.resume()
  resuming = false
  return session
}
