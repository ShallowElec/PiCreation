/**
 * How the backends stand for running a model: an engine of this machine by its builds and its plugin's Python
 * environments, a platform by its key and whether the last check of that key reached it. The model picker, the model
 * library and the engine cards read them from here, so a model reads the same wherever it is shown, and so does the
 * model a new picture starts from. A blocked state is one of the app's set (the renderer's `BLOCKED` words), with a
 * clause of why.
 */
import type { Capability, LibraryItem, LibraryState, ModelKind } from '@picreation/plugin-api'
import {
  FAILED_REASON,
  STRUCK_REASON,
  type BackendInfo,
  type BackendModel,
  type BackendSummary,
  type ComponentInfo,
  type EnvInfo,
  type OfferedItem,
} from './api'
import { SERVER_MACHINE } from './calls/machines'
import {
  canMake,
  canMakeFromText,
  defaultRecipe,
  fitRecipe,
  initialSampling,
  placeOf,
  placesOf,
  runnableModels,
  shownFor,
  type Recipe,
} from './image'
import { costsNothing, type LibraryModel, type ModelState } from './models'
import type { Lack } from './steps'

/**
 * Why the page of `engine`, which runs `at` another machine than the page or kernel asking, cannot be opened from there:
 * an engine's page answers on its own machine's loopback address only. The words after 仅本机, the same on the button
 * the page greys and in the kernel's refusal to put a request into that engine's editor.
 */
export const pageElsewhere = (engine: string, at: '服务器上' | '远程机器上' | '另一台电脑上'): string =>
  `${engine} 在${at}运行，这台设备打不开它的页面`

type Engine = Pick<BackendSummary, 'plugin' | 'id' | 'machine'>
type Envs = readonly Pick<EnvInfo, 'plugin' | 'backend' | 'state'>[]

/** A machine's backend is listed as `<id>@<machine>`. An unscoped environment serves every backend of its plugin. */
export const runsOn = (plugin: string, backend: string | undefined, b: Engine) =>
  plugin === b.plugin && (backend === undefined || b.id === (b.machine === undefined ? backend : `${backend}@${b.machine}`))

export const envsOf = <T extends Pick<EnvInfo, 'plugin' | 'backend'>>(b: Engine, envs: readonly T[]): T[] =>
  envs.filter((e) => runsOn(e.plugin, e.backend, b))

/** Where a backend that runs on this machine stands, as its card's pill says it. */
export type EngineState = 'ready' | 'installing' | 'absent' | 'empty' | 'unset' | 'failed' | 'starting'

/** The builds of its engine a backend offers to install, as its library lists them. */
export const engineBuilds = (b: Pick<BackendSummary, 'library'>): LibraryItem[] => b.library?.items.filter((i) => i.kind === 'engine') ?? []

/**
 * An engine build downloading or one of the engine's Python environments being built is an install whatever else holds,
 * since its card then shows the progress. One that has not reported yet, or says what it is busy with, as while it
 * starts its engine, is starting. A backend that offers builds and has none on disk, or could not list any, or lacks
 * an environment, is not installed, which is no failure. A service the user runs can have a library of its own
 * that offers nothing until connected. What the app installed and does not run has failed, unless
 * the backend says a model is all it lacks: one that lists none because it did not start has failed.
 */
export function engineState(
  b: Pick<BackendSummary, 'ready' | 'starting' | 'busy' | 'library' | 'noModels'>,
  envs: readonly Pick<EnvInfo, 'state'>[] = [],
): EngineState {
  const builds = engineBuilds(b)
  if (builds.some((i) => i.state === 'downloading') || envs.some((e) => e.state === 'installing')) return 'installing'
  if (b.ready) return 'ready'
  if (b.starting || b.busy !== undefined) return 'starting'
  if (builds.every((i) => i.state === 'available') && (builds.length > 0 || b.library?.problem !== undefined || b.library?.unsupported))
    return 'absent'
  if (envs.some((e) => e.state === 'absent')) return 'absent'
  if (!envs.length && (!b.library || (!b.library.items.length && !b.noModels))) return 'unset'
  return b.noModels && !builds.some((i) => i.state === 'failed') ? 'empty' : 'failed'
}

/**
 * Whether an engine in `state` is on disk, as the model library counts it: one being installed runs nothing yet, and
 * one with nothing of its own to install, such as a WebUI of the user's own that is not running, is not there either.
 */
const installed = (state: EngineState): boolean => state !== 'absent' && state !== 'unset' && state !== 'installing'

/**
 * Whether `b` runs on the machine whose Python environments a page or kernel holds: this computer, or on a server's
 * page the server, whose owner installs and manages its engines and their environments as one does this computer's.
 * Its owner's page hears the worker's environments in place of the kernel's, and a member's page none, as its engine
 * cards read them. An engine on a remote machine was set up there, and those environments say nothing of it.
 */
export const ownMachine = (b: Pick<BackendSummary, 'machine'>): boolean => b.machine === undefined || b.machine === SERVER_MACHINE

/**
 * Why engine `name`, installed and not ready, runs nothing now, by its `state`: starting, being installed, as one on a
 * remote machine is while a build of it downloads there, or not running.
 */
const notRunning = (name: string, state: EngineState): string =>
  `「${name}」${state === 'starting' ? '正在启动' : state === 'installing' ? '正在安装' : '没有运行'}`

/** Where a cloud platform's key stands, as its card's pill says it. */
export type PlatformState = 'valid' | 'invalid' | 'none' | 'unchecked' | 'offline'

/**
 * A platform the last check could not tell about counts as unchecked: its key is saved, nothing says it is wrong. One
 * the check never reached is offline, which asking again may change.
 */
export function platformState(b: Pick<BackendSummary, 'missing' | 'key'>): PlatformState {
  if (b.missing) return 'none'
  if (b.key?.state === 'valid') return 'valid'
  if (b.key?.state === 'invalid') return 'invalid'
  return b.key?.offline ? 'offline' : 'unchecked'
}

/**
 * Why a model cannot run on a backend now: a state of the app's set and why, or `elsewhere`, that backend is gone or
 * does not offer it, which choosing another fixes. `unsupported` is a model that never runs there
 * (`ModelChoice.unfit`). `plugin` is the one whose engine or key it is. `pending` and `denied` are a model someone
 * brought to a server that its owner has not approved, or declined (`approvalBlocker`).
 */
export interface Blocker {
  state: 'uninstalled' | 'stopped' | 'key' | 'elsewhere' | 'pending' | 'denied' | 'disconnected' | 'unsupported'
  why: string
  plugin?: string
  /** The remote machine whose card is the way forward. */
  machine?: string
  /** For `key`, the platform refused the key it has, as its card's 密钥无效 says, rather than having none. */
  refused?: true
}

/** A model someone brought that its server's owner has not approved, or declined (`BackendModel.approval`): its state's word and why. */
const NOT_APPROVED = {
  waiting: { state: 'pending', word: '待批准', why: '所有者批准这个工作流后才能生成' },
  declined: { state: 'denied', word: '无权限', why: '所有者拒绝了这个工作流' },
} as const

/**
 * Why a run of a model `approval` holds back is refused, by the worker and by the kernel before it is queued: the words
 * its card's tip says, 「待批准：所有者批准这个工作流后才能生成」.
 */
export const notApproved = (approval: NonNullable<BackendModel['approval']>): string =>
  `${NOT_APPROVED[approval].word}：${NOT_APPROVED[approval].why}`

/** Why `model` may not run on `backend` as its server's owner has not approved it, or declined it; null when it may. */
export function approvalBlocker(info: Pick<BackendInfo, 'models'>, model: string, backend: string): Blocker | null {
  const approval = info.models.find((m) => m.id === model && m.backend === backend)?.approval
  return approval ? { state: NOT_APPROVED[approval].state, why: NOT_APPROVED[approval].why } : null
}

/**
 * Why platform `b` wants a key before it runs anything: it has none, or the platform refused it; undefined otherwise.
 * A refused key's state is 密钥无效 already, so its why says who refused it rather than saying so again.
 */
export function keyReason(b: Pick<BackendSummary, 'name' | 'missing' | 'key'>): string | undefined {
  const key = platformState(b)
  return key === 'none' ? `「${b.name}」未填写密钥` : key === 'invalid' ? `「${b.name}」拒绝了这个密钥` : undefined
}

/** What gives platform `b` the key it wants, as the place that offers it says: 更换密钥 for one it refused, else 填写密钥. */
export const keyAction = (b: Pick<BackendSummary, 'missing' | 'key'>): string => (platformState(b) === 'invalid' ? '更换密钥' : '填写密钥')

/** The last known engine of a remote machine stays visible only to point to the machine that lost its connection. */
export const disconnectedMachine = (b: Pick<BackendSummary, 'name' | 'problem'>): string => `「${b.name}」：${b.problem ?? '连接已断开'}`

/**
 * Why `model` cannot run on `backend` now, or null when it can; `envs` are the Python environments of the plugins of
 * the page's own machine (`ownMachine`). A key the platform lacks or refused blocks it, since a run there would fail. A
 * platform the last check did not reach does not (`unreached`): the kernel asks only once a session, and the network
 * may be back, so a run tries. An engine of the page's own machine, a server's on its page, that is not ready is 未安装
 * until it is `installed`, and 未启动 after. One on a remote machine was set up there, so it is only not running,
 * starting or installing a build. Each is starting as `engineState` says, which the 模型库 and the engine cards read;
 * an SSH machine's engine has no card, only the dot of its chip on its machine's card. One that runs it holds it back
 * while its owner has not approved it (`approvalBlocker`).
 */
export function placeBlocker(info: BackendInfo, envs: Envs, model: string, backend: string): Blocker | null {
  const b = info.backends.find((x) => x.id === backend)
  if (!b) return { state: 'elsewhere', why: `找不到「${backend}」：在「运行于」中换一个` }
  const { plugin } = b
  if (b.machineOffline) return { state: 'disconnected', why: disconnectedMachine(b), plugin, machine: b.machine }
  const key = keyReason(b)
  if (key) return { state: 'key', why: key, plugin, ...(platformState(b) === 'invalid' ? { refused: true as const } : {}) }
  // Before the engine's own state: starting or installing it would not help.
  const unfit = info.models.find((m) => m.id === model && m.backend === backend)?.unfit
  if (unfit !== undefined) return { state: 'unsupported', why: unfit }
  if (!b.ready) {
    const here = ownMachine(b)
    const state = engineState(b, here ? envsOf(b, envs) : [])
    if (here && !installed(state)) {
      return { state: 'uninstalled', why: state === 'installing' ? `「${b.name}」正在安装` : `需要「${b.name}」`, plugin }
    }
    return { state: 'stopped', why: notRunning(b.name, state), plugin }
  }
  if (!info.models.some((m) => m.id === model && m.backend === backend)) {
    return { state: 'elsewhere', why: `「${b.name}」没有这个模型：在「运行于」中换一个` }
  }
  return approvalBlocker(info, model, backend)
}

/**
 * Why a model does not fit where it runs, `unfit` (`ModelChoice.unfit`), with the way out for one that fits at another
 * place it is offered at (`elsewhere`): that place, not another model.
 */
export const unfitWhy = (unfit: string, elsewhere: boolean): string => (elsewhere ? `${unfit}：在「运行于」中换一个` : unfit)

/** Why `model` cannot run where it runs or, not settled yet, on any backend that offers it; null when one can. */
export function placesBlocker(info: BackendInfo, envs: Envs, model: string): Blocker | null {
  const at = placeOf(info, model)
  const places = at === undefined ? placesOf(info, model) : [at]
  const blockers = places.map((p) => placeBlocker(info, envs, model, p))
  return blockers.some((b) => !b) ? null : (blockers[0] ?? null)
}

/** Why the platform `backend` may not answer: the last check of its key did not reach it, which a run still tries. */
export function unreached(info: Pick<BackendInfo, 'backends'>, backend: string): string | undefined {
  const b = info.backends.find((x) => x.id === backend)
  return b && platformState(b) === 'offline' ? `上次检查连不上「${b.name}」` : undefined
}

/** Of backends `places`, those whose key is not missing or refused: a run on any other fails before it reaches anything. */
export const keyed = (info: Pick<BackendInfo, 'backends'>, places: readonly string[]): string[] =>
  places.filter((p) => {
    const b = info.backends.find((x) => x.id === p)
    return !b || !keyReason(b)
  })

/**
 * Why a run of `model` may not reach its platform: where it runs or, not settled yet, every backend that offers it
 * with a key it may take (`keyed`) was not reached by the last check; undefined while one may answer.
 */
export function modelUnreached(info: BackendInfo, model: string): string | undefined {
  const at = placeOf(info, model)
  const whys = keyed(info, at === undefined ? placesOf(info, model) : [at]).map((p) => unreached(info, p))
  return whys.length && whys.every(Boolean) ? whys[0] : undefined
}

/**
 * The recipe a new picture starts from: `defaultRecipe` over only the models that can run now, so the user's default
 * gives way to one that can, and the model is empty when none can rather than one that would fail or a stand-in's.
 * Of those, one whose platform the last check reached comes before one it did not, which a run still tries. While
 * the backends are starting none is known to run yet, and the default stays, as the run waits for its backend. The
 * recipe is fitted to its model, so a default size the model does not make starts as its size of the nearest shape
 * rather than as a run its model refuses. One that then goes to another model takes that one's steps and CFG
 * (`initialSampling`).
 */
export function newPictureRecipe(settings: Parameters<typeof defaultRecipe>[0], info: BackendInfo, prompt = ''): Recipe {
  // A deliberate default can be a non-text workflow. A fallback must work in the empty canvas's prompt field.
  const runnable = runnableModels(info).filter(
    (m) => (info.runsOn[m.id] ?? m.backend) === m.backend && (m.id === settings.model || canMakeFromText(m, 'image')),
  )
  const models = [...runnable.filter((m) => !modelUnreached(info, m.id)), ...runnable.filter((m) => modelUnreached(info, m.id))]
  const model = info.starting || models.some((m) => m.id === settings.model) ? settings.model : ''
  const recipe = defaultRecipe({ ...settings, model }, { ...info, models }, prompt)
  // Fitted against its own model alone: against them all, fitting would trade an empty model, or one not reported
  // while the backends start, for the first that can make pictures.
  return initialSampling(fitRecipe(recipe, { ...info, models: info.models.filter((m) => m.id === recipe.model) }), info)
}

/** A blocker that is a state of the app's set, which a word and its tip can say. */
type Stated = Blocker & { state: Exclude<Blocker['state'], 'elsewhere'> }

/**
 * Why no model that makes videos can run now, as a key its platform refused: of those models' blockers, a key a
 * platform refused first, else the first; null while one can, or where none blocks with a state of the app's set, as
 * where no model makes videos at all.
 */
export function videoBlocker(info: BackendInfo, envs: Envs): Stated | null {
  if (runnableModels(info).some((m) => canMake(info, m.id, 'video'))) return null
  const makers = new Set(info.models.filter((m) => canMake(info, m.id, 'video')).map((m) => m.id))
  const blockers = [...makers].map((id) => placesBlocker(info, envs, id)).filter((b): b is Stated => b !== null && b.state !== 'elsewhere')
  // The person gave the key that was refused, and may only have mistyped it; a platform never set up they did not choose.
  return blockers.find((b) => b.refused) ?? blockers[0] ?? null
}

/**
 * What the 模型库's 状态 filter counts a model under, as its card says it: why it cannot run here, a state of the app's
 * set, or else the library's own state. A key its platform refused is `invalidKey`, 密钥无效, as the model picker says it.
 */
export type Standing = ModelState | 'uninstalled' | 'stopped' | 'key' | 'invalidKey' | 'disconnected' | 'unsupported'

/**
 * How a model of the 模型库 stands with the backends: its state, why where it cannot run, the backends that run it, and
 * `at`, the one it waits on: the engine to install for a file nothing installed runs (none where no engine lists it),
 * or the platform whose key to give or to ask about again.
 */
export interface ModelStanding {
  state: Standing
  why?: string
  runs: Pick<BackendSummary, 'id' | 'name' | 'ready' | 'starting' | 'busy' | 'machineOffline'>[]
  at?: BackendSummary
}

/** The kinds a backend lists among what it runs (`LibraryModel.runsOn`); a text encoder, say, it takes in unlisted. */
const RUN_KINDS = new Set<ModelKind>(['model', 'video', 'lora', 'vae', 'control'])

/**
 * The states of a file whole on disk, which an engine would run once installed: one lacking a part as well, as the
 * engine is the first thing it needs, and one with a newer version on its site.
 */
const ON_DISK = new Set<ModelState>(['ready', 'partial', 'update'])

/**
 * Whether `b` runs the files it lists: a platform does, and an engine of the page's own machine (`ownMachine`) once it
 * is on disk. One on a remote machine is there because its machine set the engine up, so it is installed whether it
 * answers or not.
 */
const runsListed = (b: BackendSummary, envs: Envs) => !!b.cloud || !ownMachine(b) || installed(engineState(b, envsOf(b, envs)))

/**
 * Whether `b` recommends a build of its engine for its machine. An engine that builds a Python environment is left
 * out: it may bring gigabytes of PyTorch for an NVIDIA GPU yet recommend its release whatever the machine.
 */
export const recommends = (b: BackendSummary, envs: Envs) =>
  engineBuilds(b).some((i) => i.recommended) && !envs.some((e) => runsOn(e.plugin, e.backend, b))

/** The way to start making pictures recommended on a machine: an engine, its build and the model it starts with. */
export interface LocalStart {
  backend: BackendSummary
  /** The build of its engine recommended for the machine. */
  engine: LibraryItem
  /** The image model its plugin recommends for the machine, with its licence where the plugin names one. */
  model?: OfferedItem
}

/**
 * The one start recommended on `machine` (this computer when undefined, as a backend's `machine` is): the first of its
 * engines that recommends a build there and a model with it, or else the first that recommends a build alone. The
 * 模型库 tags its model 推荐; with a model the empty canvas and 引擎与平台 lead with it. A start without one gives way
 * to a starter plan that fits, which the canvas offers and whose engine 引擎与平台 leads with, so the three never name
 * different engines. The engine plugins weigh the GPU in what they recommend, as MOSS recommends no build without an
 * NVIDIA GPU it runs on and sd.cpp its model only where no starter plan fits the GPU.
 */
export function localStart(backends: readonly BackendSummary[], envs: Envs, machine?: string): LocalStart | undefined {
  let alone: LocalStart | undefined
  for (const backend of backends) {
    if (backend.cloud || backend.machine !== machine || !recommends(backend, envs)) continue
    const items = backend.library?.items ?? []
    const engine = items.find((i) => i.kind === 'engine' && i.recommended)
    const model = items.find((i) => i.kind === 'model' && i.recommended)
    if (engine && model) return { backend, engine, model }
    if (engine) alone ??= { backend, engine }
  }
  return alone
}

/**
 * The engine tasks of the small tools, which an engine without a GPU does on any computer. The app takes nothing that
 * costs for one by itself (`costsNothing`), whoever asks and however the engines stand: the person names it
 * (`platformsFor`).
 */
export const SMALL_TOOLS: ReadonlySet<string> = new Set(['segment', 'remove-background', 'erase', 'depth'])

/**
 * Whether engine task `task` may go to model `m` that nobody chose for it: a small tool only to one made for it, as one
 * that draws the picture anew with the selection marked on it is slower and at times puts something else there.
 */
export const goesByItself = (m: Pick<BackendModel, 'selection'>, task: Capability): boolean => !SMALL_TOOLS.has(task) || !shownFor(m, task)

/** Whether `c`, the machine's Python, is of version `minor`, e.g. '3.12': an environment is built from no other. */
const isPython = (c: ComponentInfo, minor: string) => !!c.path && !!c.version?.startsWith(`${minor}.`)

const downloaded = (i: LibraryItem) => i.state === 'installed' || i.state === 'update'

/**
 * The model engine library `library` offers for engine task `task`: of several, one it has before one on its way,
 * before one to fetch. Undefined with none, or where the engine does not run on its machine.
 */
export function modelForTask(library: LibraryState | undefined, task: string): LibraryItem | undefined {
  if (!library || library.unsupported) return undefined
  const able = library.items.filter((i) => i.kind === 'model' && i.capabilities?.some((c) => c === task))
  return able.find(downloaded) ?? able.find((i) => i.state === 'downloading') ?? able[0]
}

/** The engine of the page's own machine (`ownMachine`) that can be set up to do task `task`, and its model for it. */
export function engineForTask(
  info: Pick<BackendInfo, 'backends'>,
  task: string,
): { backend: BackendSummary; model: LibraryItem } | undefined {
  for (const backend of info.backends) {
    const model = backend.cloud || !ownMachine(backend) ? undefined : modelForTask(backend.library, task)
    if (model) return { backend, model }
  }
  return undefined
}

/** What the backends of a plugin whose process runs nothing say, as they tell nothing of what they do. */
const DOWN = new Set<string | undefined>([FAILED_REASON, STRUCK_REASON])

/**
 * Why no engine of the page's own machine does small tool `task`, in the words of the one made for it: it does not run
 * on this system, or what keeps it from running; or in those of one whose plugin did not start or crashed too often,
 * which may be the one. Someone who may not install (`mayInstall`) is sent to the owner. `lacks` is how that engine
 * stands. Undefined where none says so.
 */
export function engineProblem(
  info: {
    models: readonly Pick<BackendModel, 'backend' | 'capabilities'>[]
    backends: readonly Pick<BackendSummary, 'id' | 'name' | 'ready' | 'cloud' | 'machine' | 'problem' | 'busy' | 'library'>[]
  },
  task: string,
  mayInstall = true,
): { name: string; problem: string; lacks: Lack } | undefined {
  if (!SMALL_TOOLS.has(task)) return undefined
  const does = (list: readonly { capabilities?: readonly string[] }[] = []) => list.some((x) => x.capabilities?.includes(task))
  const has = (b: { id: string }) => does(info.models.filter((m) => m.backend === b.id))
  // One that has the model and runs it is passed over for its price, which is no problem of its own.
  const engines = info.backends.filter((b) => !b.cloud && ownMachine(b) && !(b.ready && has(b)))
  const made = engines.filter((b) => does(b.library?.items) || has(b))
  for (const b of made.length ? made : engines.filter((b) => DOWN.has(b.problem))) {
    const own = mayInstall || !modelForTask(b.library, task) ? (b.problem ?? b.busy) : '联系所有者安装'
    const problem = b.library?.unsupported ?? own
    if (problem === undefined) continue
    return { name: b.name, problem, lacks: b.library?.unsupported ? 'unsupported' : DOWN.has(b.problem) ? 'stopped' : 'uninstalled' }
  }
  return undefined
}

/** The backends that can do engine task `task` now: ready, with a key that was not refused where they want one. */
const readyFor = (info: Pick<BackendInfo, 'models' | 'backends'>, task: string): BackendSummary[] => {
  const offering = new Set(info.models.flatMap((m) => (m.capabilities.includes(task) ? [m.backend] : [])))
  return info.backends.filter((b) => offering.has(b.id) && b.ready && !keyReason(b))
}

/** Whether a model of `b` that can do engine task `task` costs nothing there (`costsNothing`). */
const freeFor = (info: Pick<BackendInfo, 'models'>, b: BackendSummary, task: string): boolean =>
  info.models.some((m) => m.backend === b.id && m.capabilities.includes(task) && costsNothing(b, m))

/**
 * The backends that can do engine task `task` now where the person chose no model for it: on no machine paid for by the
 * time, which runs only what is sent there, and for a small tool only on a model made for it (`goesByItself`), where it
 * costs nothing (`SMALL_TOOLS`).
 */
export const backendsFor = (info: Pick<BackendInfo, 'models' | 'backends'>, task: string): BackendSummary[] => {
  const models = info.models.filter((m) => goesByItself(m, task))
  return readyFor({ ...info, models }, task).filter((b) => !b.billed && (!SMALL_TOOLS.has(task) || freeFor({ models }, b, task)))
}

/**
 * The platforms that can do engine task `task` now, once the person names one of their models for it. A server's engine
 * that does it only for a price is one of them, and comes first: the picture stays on the server.
 */
export const platformsFor = (info: Pick<BackendInfo, 'models' | 'backends'>, task: string): BackendSummary[] => {
  const paid = readyFor(info, task).filter((b) => !b.billed && !freeFor(info, b, task))
  return [...paid.filter((b) => !b.cloud), ...paid.filter((b) => b.cloud)]
}

/** About what uv downloads for a Python, which nothing tells before it does: 20 to 35 MB by the system. */
const PYTHON_BYTES = 30e6

/** What an engine of this machine still has to fetch before it can do a task (`taskSetup`), with sizes in bytes. */
export interface TaskSetup {
  /**
   * `missing`, some of it is neither here nor on its way; `coming`, all of it is on its way, or here and the engine has
   * yet to take it up; `paused`, it would be but for a download the person paused; `failed`, some of it stopped, and
   * `problem` says why.
   */
  state: 'missing' | 'coming' | 'paused' | 'failed'
  /** Some of it is on its way, however the rest stands. */
  moving: boolean
  problem?: string
  /** What uv or the system said of it, which `problem` puts into a sentence. */
  detail?: string
  /** All it lacks is a newer version of an environment it has, so this is no first use. */
  update: boolean
  /** What is neither here nor on its way: what starting it downloads. */
  ask: number
  /** What is not here, on its way or not, and the part of that still to come. */
  whole: number
  left: number
  envs: EnvInfo[]
  models: { backend: string; item: LibraryItem }[]
}

/**
 * What the page's own machine lacks to do engine tasks `tasks`: for each that nothing ready does, the model of the
 * engine that can be set up for it (`engineForTask`), the Python environment it runs on and, for one still to be
 * built, uv and a Python of its version where the machine has none. Undefined when each can be done, when one can be
 * neither done nor set up here, and until every backend has reported, as the one that does it may be missing. Sizes are
 * those known by now, as uv's comes with the look for newer versions.
 */
export function taskSetup(
  tasks: readonly string[],
  info: Pick<BackendInfo, 'starting' | 'models' | 'backends'>,
  envs: readonly EnvInfo[],
  components: readonly ComponentInfo[],
): TaskSetup | undefined {
  if (info.starting) return undefined
  const undone = tasks.flatMap((task) => (backendsFor(info, task).length ? [] : [engineForTask(info, task)]))
  const engines = undone.flatMap((engine) => engine ?? [])
  if (!undone.length || engines.length < undone.length) return undefined
  const models = engines
    .filter(({ model }, i) => !downloaded(model) && engines.findIndex((e) => e.model === model) === i)
    .map(({ backend, model }) => ({ backend: backend.id, item: model }))
  const lacking = envs.filter((e) => e.state !== 'ready' && engines.some(({ backend }) => runsOn(e.plugin, e.backend, backend)))
  // What building an environment brings first, where the machine has none that does.
  const tools = components.filter((c) =>
    c.id === 'uv' ? lacking.length > 0 && !c.path : c.id === 'python' && lacking.some((e) => e.python && !isPython(c, e.python)),
  )
  const building = lacking.some((e) => e.state === 'installing')
  const part = (coming: boolean, size = 0, fraction = 0) => ({ coming, size, left: size * (1 - fraction) })
  const parts = [
    ...lacking.map((e) => part(e.state === 'installing', e.bytes, e.progress?.fraction)),
    ...models.map(({ item }) => part(item.state === 'downloading' && !item.paused, item.size, item.progress?.fraction)),
    // The environment being built says why where one of these fails.
    ...tools.map((c) => part(building, c.id === 'python' ? PYTHON_BYTES : c.size, c.progress?.fraction)),
  ]
  const sum = (of: (p: (typeof parts)[number]) => number) => parts.reduce((total, p) => total + of(p), 0)
  const failed = [...lacking, ...models.map((m) => m.item)].find((x) => x.state === 'failed')
  const paused = models.filter(({ item }) => item.paused).length
  const still = parts.filter((p) => !p.coming).length
  return {
    state: failed ? 'failed' : !still ? 'coming' : still === paused ? 'paused' : 'missing',
    moving: still < parts.length,
    ...(failed?.problem === undefined ? {} : { problem: failed.problem }),
    ...(failed?.detail === undefined ? {} : { detail: failed.detail }),
    update: !models.length && lacking.length > 0 && lacking.every((e) => e.state === 'outdated'),
    ask: sum((p) => (p.coming ? 0 : p.left)),
    whole: sum((p) => p.size),
    left: sum((p) => p.left),
    envs: lacking,
    models,
  }
}

/** A platform's model: blocked only while no platform that offers it has a key that is good or not checked yet. */
function platformStanding(m: LibraryModel, info: Pick<BackendInfo, 'backends'>): ModelStanding {
  const platforms = info.backends.filter((b) => b.cloud && m.runsOn.includes(b.id))
  const own = { state: m.state, runs: platforms }
  if (!platforms.length || platforms.some((b) => ['valid', 'unchecked'].includes(platformState(b)))) return own
  const away = platforms.find((b) => platformState(b) === 'offline')
  if (away) return { ...own, state: 'disconnected', why: unreached(info, away.id), at: away }
  // Each platform lacks a key or refused it: the first one's is the key to give.
  const [first] = platforms as [BackendSummary]
  return { ...own, state: platformState(first) === 'invalid' ? 'invalidKey' : 'key', why: keyReason(first), at: first }
}

/**
 * How model `m` of the 模型库 stands, as its card, its row, its details and the 状态 filter show it; `envs` are the
 * Python environments of the plugins of the page's own machine (`ownMachine`). A platform's model stands as its
 * platforms' keys do. A backend lists the files it finds whether or not a build of its engine is installed, as sd.cpp
 * does, so only an installed one runs a file. A file no backend lists, as sd.cpp lists no LoRA, cannot be told about
 * while some engine is installed; with none installed, nothing runs it.
 */
export function modelStanding(m: LibraryModel, info: Pick<BackendInfo, 'backends'>, envs: Envs): ModelStanding {
  if (m.source === 'cloud') return platformStanding(m, info)
  const listed = m.runsOn.map((id) => info.backends.find((b) => b.id === id) ?? id)
  // A backend the page has not heard of yet runs what the kernel says it lists.
  const runs = listed.flatMap((b) => (typeof b === 'string' ? [{ id: b, name: b, ready: true }] : runsListed(b, envs) ? [b] : []))
  const own = { state: m.state, runs }
  if (!ON_DISK.has(m.state) || !RUN_KINDS.has(m.kind)) return own
  // Neither an engine nor a part of it would make it run.
  if (m.unfit !== undefined) return { state: 'unsupported', why: m.unfit, runs: [] }
  const engines = listed.filter((b): b is BackendSummary => typeof b !== 'string')
  if (listed.length === 0)
    return info.backends.some((b) => !b.cloud && runsListed(b, envs)) ? own : { ...own, state: 'uninstalled', why: '没有能用它的引擎' }
  if (runs.length === 0) {
    // None runs it, so each one listed is a backend the page knows; the one recommended for this machine comes first,
    // and is the one named: 未安装 is said of the engine, which a file read as missing is not.
    const [at] = [...engines.filter((b) => recommends(b, envs)), ...engines.filter((b) => !recommends(b, envs))] as [BackendSummary]
    return { ...own, state: 'uninstalled', why: at.ownName ?? at.name, at }
  }
  if (m.lacking) return { ...own, state: 'partial', why: m.lacking.why }
  // A missing part or a newer version says more of a file whose engine is only not running.
  if (m.state !== 'ready' || runs.some((b) => b.ready)) return own
  // The synthetic fallback above is always ready, so each remaining run is a known backend.
  const running = runs as [BackendSummary, ...BackendSummary[]]
  const stopped = running.find((b) => !b.machineOffline)
  if (stopped) return { ...own, state: 'stopped', why: notRunning(stopped.name, engineState(stopped)) }
  const [offline] = running
  return { ...own, state: 'disconnected', why: disconnectedMachine(offline), at: offline }
}
