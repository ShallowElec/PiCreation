import { randomUUID } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { ACTIVITY, Activity } from './activity'
import { AgentModes } from './agentModes'
import { OWNER } from './auth'
import { bringsSource, changesSource } from './carried'
import { onceAMinute } from './faults'
import { gpuRunner } from './gpu/fixes'
import { KeptRuns } from './keptRuns'
import { LEDGER, Ledger } from './ledger'
import type { KernelParts } from './parts'
import { ASSETS, folderThere, Project } from './project'
import { projectFile } from './projectFiles'
import { hasProject } from './projects'
import { keepAnswers, Questions } from './questions'
import { laneAt } from './runs'
import { Session } from './session'
import type { GpuState, LostTasks } from './shared/api'
import { titleAt } from './shared/image'
import { inWords, messageOf, UNKNOWN } from './shared/reason'
import { newPictureRecipe } from './shared/standing'

const UNMONITORED_GPU: GpuState = { devices: [], holders: [], others: [], pressure: 'ok' }

type KeptRunsParts = Pick<KernelParts, 'logs' | 'persons'>
type StartParts = Pick<
  KernelParts,
  | 'backends'
  | 'formats'
  | 'logs'
  | 'emit'
  | 'version'
  | 'plugins'
  | 'gpuMonitor'
  | 'steps'
  | 'settings'
  | 'library'
  | 'carried'
  | 'personAt'
  | 'live'
  | 'spend'
  | 'accountNeeded'
  | 'grants'
  | 'nodeTypes'
>

/**
 * Opens the project in `dir`, and returns its name and how to start it, with the runs kept from its last time, as a
 * session wired to the kernel's backends, log and events. The caller closes its current session between the two, reading
 * which one that is only then: a project that cannot open leaves it be, and a switch that finished opening meanwhile has
 * its session closed rather than left running. The kept runs and the ledger are read again at the start, as the session
 * that closes may have put spend of a rented machine down to this project meanwhile.
 * `tell` hears what the person is to be told of them once.
 */
export async function openSession(
  parts: StartParts & KeptRunsParts & Pick<KernelParts, 'dataDir' | 'projects' | 'principals' | 'gateway'>,
  dir: string,
  name: string,
  tell: (notice: LostTasks) => void,
): Promise<{ name: string; start: () => Promise<Session> }> {
  const { dataDir, version, logs, projects } = parts
  // One made here only now is not the one that was in this folder before. With its `assets/` there it is that one, which
  // lost its file.
  if (!(await hasProject(dir)) && !(await folderThere(join(dir, ASSETS)))) await projects.newIn(dir)
  const project = await Project.open(dir, name, version, (message) => logs.add('kernel', 'warn', message))
  const keptFile = KeptRuns.fileOf(dataDir, dir)
  await mkdir(dirname(keptFile), { recursive: true })
  await readFile(keptFile).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
  })
  const modesFile = projectFile(dataDir, 'agents', dir)
  await mkdir(dirname(modesFile), { recursive: true })
  const questionsFile = projectFile(dataDir, 'questions', dir)
  await mkdir(dirname(questionsFile), { recursive: true })
  // Opened, as one whose last line is cut has to be written to. What it warns of is said at the start.
  await Ledger.open(join(dir, LEDGER), () => undefined)
  return {
    name: project.name,
    async start() {
      const kept = await keptRuns(parts, keptFile, project, tell)
      const warn = (message: string) => logs.add('kernel', 'warn', message)
      // Unlike the ledger it opens whatever its file is like, so it is not tried before.
      const activity = await Activity.open(join(dir, ACTIVITY), { cut: logs.shown, warn })
      const modes = await AgentModes.open(modesFile, warn)
      const { live, principals, gateway } = parts
      const questions = await Questions.open(
        questionsFile,
        warn,
        ({ who, at }) => {
          // The built-in agent's conversations ended with the kernel or the project; an external one may have been stopped,
          // or its token revoked, while the project was closed. A server's tokens are its gateway's.
          if (who.startsWith('agent:') || live.stoppedSince(who, at)) return false
          return gateway !== undefined || principals.list().some(({ id }) => who === `external:${id}`)
        },
        activity,
      )
      return start(parts, project, kept, await Ledger.open(join(dir, LEDGER), warn), activity, modes, questions)
    },
  }
}

/** The runs kept in `file` for `project`, and what their people chose, read for them to go on with. */
async function keptRuns(
  { logs, persons }: KeptRunsParts,
  file: string,
  { dir, name }: Project,
  tell: (notice: LostTasks) => void,
): Promise<KeptRuns> {
  const kept = await KeptRuns.open(file, (error) => logs.add('kernel', 'warn', `the runs kept for ${dir} are damaged: ${messageOf(error)}`))
  // Nothing says any more which task it was, so nothing else would.
  if (kept.lost) tell({ project: name, ...kept.lost })
  // A kept run goes on where its person chose to run its model, which a server's gateway keeps: had it been picked up
  // before they were read, it would go where no one chose. One who cannot be read, as no longer let into the project,
  // has their runs fail as anyone's with no choice would, and the project opens for the others.
  const accounts = new Set([...kept.list(), ...kept.paid()].flatMap((run) => run.origin?.account ?? []))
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
  return kept
}

function start(
  parts: StartParts,
  project: Project,
  kept: KeptRuns,
  ledger: Ledger,
  activity: Activity,
  modes: AgentModes,
  questions: Questions,
): Session {
  const { backends, formats, logs, emit, version } = parts
  /** The pictures whose failure is in the log already, so each failure is logged once. */
  let failed = new Set<string>()
  /** While `resume` runs: the failures it lists again were logged when they happened, before the restart. */
  let resuming = false
  const once = onceAMinute()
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
          gpu: () => parts.gpuMonitor?.state() ?? UNMONITORED_GPU,
        }),
      shown: logs.shown,
      current: (kind, id) => backends.current(kind, id),
      starting: () => backends.starting(),
      check: (job, assetPath) => backends.check(job, assetPath),
      listed: (job) => backends.listed(job),
      unpriced: (job) => backends.unpriced(job),
      priceable: (asked, signal) => backends.priceable(asked, signal),
      blocked: (recipe, account) => backends.blocked(recipe, account),
      keepPlace: (model, account) => backends.keepPlace(model, account),
      offering: (account) => backends.info(account),
      platforms: backends,
      running: (kind) => parts.plugins.running(kind.slice(0, kind.indexOf(':'))),
      laneOf: (model, account, on) =>
        laneAt(on === undefined ? placed(model, account)?.backend : backends.info(account).backends.find((b) => b.id === on)),
      steps: parts.steps,
      // A selection answers the page's call; only the session's end cancels it, or a look at a picture nobody waits for any
      // more, and neither reports progress.
      task: (call, dir, signal, pay) => backends.task(call, dir, signal, () => undefined, pay),
      checkTask: (call) => backends.checkTask(call),
      named: (recipe, account) => backends.named(recipe, account),
      quoted: (named, recipe, account) => backends.quoted(named, recipe, account),
      // The bus's commands name no person, so a picture made without a recipe takes the owner's defaults.
      newRecipe: () => newPictureRecipe(parts.settings(OWNER), backends.info(OWNER)),
      provenance: (job, sentTo) => {
        const made = backends.provenance(job, sentTo)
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
        if (!('broadcast' in update)) return emit('history', update)
        emit('update', update)
        // A card pasted, or brought back by an undo, may carry a model a backend here lacks, read for the person who did.
        if (update.broadcast.changes.some(bringsSource)) void parts.carried.ensure(parts.personAt(update.broadcast.actor))
        // Who is offered a model someone brought follows the files the project carries.
        if (update.broadcast.changes.some(changesSource)) backends.refresh()
      },
      runs: (runs) => {
        for (const r of runs) {
          // A run the app was closed on did not fail.
          if (r.state !== 'failed' || r.interrupted || resuming || failed.has(r.node)) continue
          const picture = titleAt(session.bus.document, r.node) || r.node
          // The panel shows it, in the words the card uses; what a plugin's call failed with, which has a code, is there
          // already, from its host.
          const said = r.detail && r.code === undefined ? `（${r.detail}）` : ''
          logs.add('kernel', 'error', `「${picture}」生成失败：${r.message}${said}`)
        }
        failed = new Set(runs.flatMap((r) => (r.state === 'failed' ? [r.node] : [])))
        emit('runs', runs)
      },
      // As the owner sees them, which the person channel turns into each hearer's own (`personal.ts`).
      openRequests: () => {
        emit('openRequests', session.openRequests(OWNER))
        // What a stopped agent's runs may still cost.
        parts.live.changed()
      },
      llmSpent: () => emit('llmSpent', parts.spend.outsideRuns(OWNER, session)),
      spent: () => emit('spent', parts.spend.spent(OWNER, session)),
      save: (state) => emit('save', state),
      error: (error) => {
        logs.failed('could not save the project', error)
        // It is tried again and again, and the mark at the project's name stays for as long as that fails.
        const reason = inWords(error, parts.accountNeeded) ?? UNKNOWN
        // By its code, as the system's words name the temporary file, another each time.
        once((error as NodeJS.ErrnoException).code ?? reason, (more) => {
          if (more === 0) emit('error', `项目保存失败：${reason}`)
        })
      },
    },
    randomUUID,
    kept,
    parts.grants,
    parts.nodeTypes,
    ledger,
    parts.accountNeeded,
    activity,
    (actor) => parts.personAt(actor)?.name,
    modes,
    questions,
  )
  activity.listen((entry) => {
    if (!session.closed) emit('activity', entry ? { entry: session.viewOf(entry, OWNER) } : { unsaved: activity.unsaved })
  })
  keepAnswers(questions, activity)
  session.films.listen((job) => emit('filmJob', job))
  resuming = true
  session.resume()
  resuming = false
  return session
}
