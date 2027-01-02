/**
 * The backends that make pictures, videos and sound, as the app sees them. Plugins register backends in the plugin
 * host; this keeps what each one offers, knows which one each model runs on, and turns a node's run into the requests
 * that backend takes: one per picture asked for, each writing into a temporary folder that the project then stores from.
 */
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { equal } from '@picreation/core'
import {
  type BackendCatalog,
  type Capability,
  type CheckResult,
  type Choice,
  type Cost,
  creativeToolsSchema,
  type Credentials,
  type GenerateRequest,
  type JobState,
  type JobStatus,
  type LibraryState,
  type Made,
  type MediaKind,
  type ModelChoice,
  type ModelStart,
  type ModelFamily,
  type ModelField,
  type Output,
  type Progress,
  recipeFieldProblem,
  type RequestDescription,
  type StudioTool,
  type SelectionWay,
} from '@picreation/plugin-api'
import { QUALITY_LEVEL_IDS, qualityLevel, unmappedTier } from '@picreation/plugin-api/quality'
import { countInputPictures, MESSAGES, outsideDefinition, refusedKey, stalled, unreachable } from '@picreation/provider-kit'
import { capabilityVerb } from '@picreation/provider-kit/verbs'
import { OWNER } from './auth'
import { computeRefusal, matchesCompute, runCompute, targetOf } from './computeTarget'
import type { RunHistory } from './performance'
import { measured, workload } from './shared/performance'
import { APP } from './shared/aiLabel'
import type {
  BackendInfo,
  BackendModel,
  BackendSummary,
  Contribution,
  CredentialInfo,
  KeyCheck,
  LibraryMethod,
  OfferedItem,
  PipelineInfo,
  UpdatePolicy,
} from './shared/api'
import { SERVER_MACHINE } from './shared/calls/machines'
import { inputsOf, mapInputs, type Account } from './shared/calls/worker'
import {
  canMake,
  capabilitiesOf,
  controlFor,
  fitBlocker,
  hintsAt,
  inputIssue,
  levelOf,
  resolvePlace,
  runsAt,
  runnableModels,
  samplingControls,
  shownFor,
  speechBlocker,
  sumCosts,
  type Input,
  type MadeCast,
  type Offering,
  type Provenance,
  type Recipe,
} from './shared/image'
import { isPictureAsset } from './shared/mediaId'
import { projectMesh } from './project'
import { levelMesh, type LevelPlacement } from './shared/levelMesh'
import {
  autoV2,
  costsNothing,
  entryOf,
  formerRefs,
  modelRef,
  modelTitle,
  pathIn,
  renamedRecipe,
  type ChoiceKind,
  type LibraryEntry,
} from './shared/models'
import { currentValues, droppedFields, droppedWords, fieldsProblem } from './shared/modelFields'
import { modelRepo, modelSheet } from './shared/modelSheets'
import { creativePlan } from './shared/creativePlan'
import { studioNativeSize } from './shared/studio'
import { annotate } from './annotation'
import { withoutLegacyDesign } from './shared/creationMigration'
import type { Drawing } from './shared/drawing'
import { readsNoChinese, sentWords } from './shared/promptLanguage'
import { NEED_KIND, readiness } from './shared/readiness'
import { worded } from './shared/reason'
import { KernelError } from './shared/rpc'
import {
  dearerWords,
  type EngineWait,
  type JobCheck,
  type NamedPlace,
  type NamedPlaces,
  type Offer,
  type StepPlaces,
} from './shared/places'
import { engineProblem, goesByItself, modelForTask, notApproved, ownMachine, pageElsewhere, SMALL_TOOLS, unfitWhy } from './shared/standing'
import {
  asksNoMore,
  perRun,
  type Box,
  type Hourly,
  type Lack,
  type Listed,
  type ModelOnBackend,
  type Size,
  type Unpriced,
} from './shared/steps'
import { plainPicture } from './codec'
import type { Bitmap, Codec } from './edits'
import { byTheHour } from './estimate'
import { masked } from './masked'
import type { PaidRequest, Platform } from './keptRuns'
import type { PaidCall, Paying, Price } from './paid'
import { PluginError } from './pluginHost'
import type { ProviderHealth } from './providerHealth'
import type { RequestFolders } from './requestFolders'
import { PluginGone, RunFailure } from './runs'
import { shownSaid } from './said'
import {
  engineLimits,
  erase,
  redraw,
  redrawPasses,
  redrawPlan,
  type Engine,
  type EngineAsk,
  instruct,
  instructPlan,
  maskBox,
  maskIssue,
  type EngineLimits,
  type EraseEngine,
  type EraseSpec,
  type InstructEngine,
  type InstructSpec,
  type Redrawn,
  type RedrawSpec,
  type Shown,
  wholeRun,
} from './redraw'

/** One run: a node's recipe and inputs as they were when the run was asked for. */
export interface Job {
  node: string
  recipe: Recipe
  /** The editable control asset when a new output size requires rendering it again, never a worker input. */
  drawing?: Drawing
  /**
   * The node's own prompt, which `recipe`'s holds joined with the words of a text that feeds it, and its results keep
   * (`made.ownPrompt`). None while the text's words take its place, as it has no part in the run, and none in a run kept
   * from an app older than that.
   */
  ownPrompt?: string
  /** In place of `ownPrompt`, the words of the node's shot, which it runs with as it has none of its own (`made.followed`). */
  followed?: string
  /** The node's own negative prompt, which `recipe`'s holds joined with what its settings are to be without (`made.ownNegative`). */
  ownNegative?: string
  inputs: Input[]
  /** The settings it is made with, which its results keep (`made.cast`); the pictures of theirs it takes are among `inputs`. */
  cast?: MadeCast[]
  /** How many of its pictures an earlier run of it made, which this one leaves out (`RunState.partial`). */
  skip?: number
  /** An approved single take: fixed inputs, no subsequent edits, no change of engine or price increase, even after a restart. */
  bound?: { on: string; plugin: string; cloud: boolean; machine?: string; cost?: Cost; design?: string }
  /** The account it runs for: whose keys it signs in with and where they chose its model to run. */
  account?: string
}

/**
 * One engine task, such as cutting a picture's subject out: what to do, the files it works on and the size of what it
 * makes. `recipe` is the picture's: its model is tried for the task, and the request's sampling starts from it.
 */
export interface TaskCall {
  task: Capability
  recipe: Recipe
  /** The model the user chose for the task; left out or '', the app chooses (`Backends.task`). */
  model?: string
  /** The backend that runs that model, by id; left out, where the person chose to run it. */
  on?: string
  /**
   * What the checks named as the run this is of was started. A run goes where its check said, for no more than it said:
   * what asks more by now is refused, with why and its price (`#asShown`), also on a model the person chose. Left out for
   * a check of the person's.
   */
  named?: NamedPlaces
  /** The prices the chosen model listed as the person agreed to it, in place of what a check `named`. */
  prices?: Listed['prices']
  /** What it makes; a picture unless said. */
  kind?: MediaKind
  /** The picture an `inpaint` is for was made wider, and its mask marks the margins (`RedrawRequest.mode`). */
  extend?: boolean
  media?: string[]
  /** Pictures in `media` for a check before the files exist. */
  inputPictures?: number
  /** Position in a multi-call step and what its spend gate reserved for this request. */
  stepIndex?: number
  reserved?: Cost
  /** Pictures it follows; for `instruct-edit`, the one picture it changes. */
  references?: string[]
  prompt?: string
  params?: Record<string, JobState>
  width: number
  height: number
  duration?: number
  seed?: number | null
  /** Only on an engine, as a platform may charge for it, and nobody was asked or can name one. */
  free?: true
  /** The account it runs for, as a job's (`Job.account`), and its name, which a server's worker is told with it. */
  account?: string
  accountName?: string
}

/**
 * A run's progress as the queue shows it: the share done is always known, estimated when the backend did not say. A run
 * on this machine's GPU also says how much of its memory is in use; one on a remote machine says which, by id; one of
 * edit steps, which step it is on (`RunState`).
 */
export type RunProgress = Omit<Progress, 'fraction'> & {
  fraction: number
  vram?: Vram
  machine?: string
  /** `base`: the run made the picture before it came to its edit steps, which counts as the first of its passes. */
  step?: { id: string; index: number; count: number; base?: true }
  /** It has taken longer than the model usually does, so no time left is known (`estimated`). */
  overdue?: true
  /** It has not begun: it waits for an engine to start. */
  waits?: EngineWait
}

/** The memory in use on the GPU a run uses, and all it has. */
interface Vram {
  usedBytes: number
  totalBytes: number
}

/** What a run of a job reports, and where it starts. */
export interface GenerateHooks {
  signal: AbortSignal
  progress(progress: RunProgress): void
  /** Each preview PNG as it comes. */
  preview(png: Uint8Array): void
  /**
   * Where to start after a restart: the first request not finished, with the state its backend handed over, or the paid
   * request it was `sent` as, which is collected where it went.
   */
  from?: {
    index: number
    state?: JobState
    sent?: Pick<PaidRequest, 'request'> & { to: Platform }
    /** A clip's saved key belongs to this worker. Only an explicit continuation may order when it finds no receipt. */
    machine?: { id: string; on: string; collect: boolean }
  }
  /**
   * Request `index`, which costs money, is about to be sent for the first time: throws where whoever started the run did
   * not agree to what `check` says that one of a recipe costs there now.
   */
  agreed?(index: number, check: (recipe: Recipe) => Promise<JobCheck>): Promise<void>
  /** The storyboard's selected first frame and destination must still be those confirmed when the request leaves. */
  verifyVideo?(job: Job, backend: string): void
  /** Maximum approved server GPU rate; null when the server was free. */
  serverRate?: Cost | null
  /** Request `index` was handed to a machine or an engine that keeps its jobs; `state` finds it again. */
  submitted(index: number, state: JobState): void | Promise<void>
  /** Follows request `index`, which may cost money at platform `to`; `request` is absent for the one `from` names. */
  paid?(index: number, to: Platform, request?: GenerateRequest, price?: Price): PaidCall
  /**
   * Takes what request `index` made, with the seed it used, before its files are deleted. A platform that tells no seed,
   * when none was sent, leaves it out: a made-up one would not make the picture again.
   */
  made(index: number, made: Made): Promise<void>
  /** Whose run it is, as its origin names them (`RunOrigin`). */
  account?: Account
}

/** What runs a picture's jobs. */
export interface Runner {
  generate(job: Job, hooks: GenerateHooks): Promise<void>
  /** A restored run can be cancelled before its turn to look up a receipt. Only its original worker can cancel it. */
  cancelMachine?(backend: string, state: JobState): Promise<void> | undefined
}

/** One call to a backend's `generate` (or its `resume`, with `state`). */
export interface Call {
  credentials: Credentials
  signal: AbortSignal
  progress(progress: Progress): void
  /** See JobContext.submitted. */
  submitted(state: JobState): void | Promise<void>
  /** What keeps a request that may cost money; a call without it is not one. */
  paid?: Pick<PaidCall, 'sending' | 'ended'>
  state?: JobState
  /**
   * The kernel keeps what `submitted` hands over and picks the request up after a restart, so the kernel stopping leaves
   * it running; one it would run again instead is cancelled then, so it is not paid for twice.
   */
  resumes?: boolean
  /** Whose request it is, which a server's worker, serving several people, is told. */
  account?: Account
  serverRate?: Cost | null
  /** A machine can still be uploading inputs after the local checks have passed. */
  beforeSubmit?(): void
  /** What a worker lookup that finds no job may do: leave the run held, or recheck an explicit continuation. */
  ifMissing?: 'hold' | (() => Promise<void>)
}

/** How to reach backends: the plugin host, or a stand-in in tests. */
export interface BackendCalls {
  check(backend: string, request: GenerateRequest, credentials: Credentials): Promise<CheckResult>
  /** The backend's own form of `request`; null when it has none. */
  describe(backend: string, request: GenerateRequest): Promise<RequestDescription | null>
  /**
   * Puts `request` into the engine's own editor and answers the address of its page; see Backend.edit. Absent where
   * nothing reaches a backend's `edit`, as in tests.
   */
  edit?(backend: string, request: GenerateRequest): Promise<{ url: string }>
  generate(backend: string, request: GenerateRequest, call: Call): Promise<Made>
  balance(backend: string, credentials: Credentials): Promise<Cost | null>
  /** Whether the backend could ask its provider about `credentials` and was told they are taken; see Backend.checkKey. */
  checkKey?(backend: string, credentials: Credentials): Promise<boolean>
  /** Asks where the job a cloud backend handed over as `state` stands; see Backend.query. */
  query?(backend: string, state: JobState, credentials: Credentials): Promise<JobStatus>
  libraryCall(backend: string, method: LibraryMethod, args: unknown[]): Promise<void>
  /**
   * The kernel has kept what the request it handed over as `state` made, so whoever ran it may let its files go: a
   * machine's worker keeps them until it hears this. Absent where nothing waits for it.
   */
  taken?(backend: string, state: JobState): Promise<void>
  /** Cancels a saved machine handover that has no active call to abort. */
  cancelMachine?(state: JobState): Promise<void>
  /**
   * Why `backend` cannot run `model`, which it was chosen for and does not have, with what would get the model there, as
   * a machine's worker downloading it. Absent where nothing would.
   */
  lacking?(backend: string, model: string): Error
}

/** Why a backend without `edit` is asked to put a request into its engine's editor. */
const NO_EDITOR = '不支持：这个引擎没有可以打开的编辑器'

/**
 * Which of several local backends able to do a task answers it, by the level of its model (`QualityLevel`): an object is
 * selected with a click, which must neither wait for a large model nor take the GPU from a picture being made, so the
 * quickest does it; a cut-out is waited for, so the best does. Any other task goes to the first declared.
 */
const PREFERS: Partial<Record<Capability, 'quickest' | 'best'>> = { segment: 'quickest', 'remove-background': 'best' }

/** A backend a plugin's manifest declares. */
export interface DeclaredBackend {
  id: string
  name: string
  plugin: string
  variants?: NonNullable<BackendSummary['variants']>
  /** The version of the plugin, which each result it makes records. */
  version: string
  /** Its plugin was written by an agent from a platform's docs, so its errors count towards a repair (providerHealth.ts). */
  generated?: boolean
  /** The remote machine it runs on (`machines/`), by id; absent for one of this machine's plugins. */
  machine?: string
  /** Its remote machine is temporarily not connected, so its last catalog is only kept to explain what happened. */
  machineOffline?: true
  unindexed?: number
  /** For a remote machine's, its name there, without the machine that `name` adds for lists of every machine's. */
  ownName?: string
  /** Runs on it are paid for by the time, so none lands there unless the person chose it. */
  billed?: boolean
  /** The ids of its plugin's recipe fields, which its models' own fields may not take (`accepted`). */
  recipeFields?: string[]
}

/** A recipe's model, with the refs that name the file it stands for, which name it in a message where nothing else does. */
type Named = Pick<Recipe, 'model' | 'refs'>

/** A backend, ready to take a request. */
interface Ready {
  backend: string
  catalog: BackendCatalog
  calls: BackendCalls
  credentials: Credentials
}

/** What `model` costs by the hour, on a server that charges by the time. */
function rateOf(model: ModelChoice): Cost | undefined {
  const price = model.prices?.find((p) => p.per === 'hour')
  return price && { amount: price.amount, currency: price.currency }
}

/** What a task goes to, and what kept a backend tried before it from taking the task, if one could have. */
interface Chosen {
  ready: Ready
  model: ModelChoice
  blocked?: string
}

/** That a task goes nowhere yet, and the engine it waits for, by name: one that may take it and is still starting. */
interface Waiting {
  waitsFor: string
}

/** The model chosen for a redraw, when one was, what its run's checks named, and whether it fills new margins (`TaskCall`). */
interface Going {
  model?: string | undefined
  named?: NamedPlaces | undefined
  extend?: boolean | undefined
  /** What the redraw still needs where its model takes no mask, which may be known only once its engine has started. */
  lacks?: string | undefined
}

const isChosen = (goes: Chosen | Waiting | Error): goes is Chosen => 'ready' in goes

/**
 * What a check of an engine call says: besides the answer, who would run it, a note on how it runs, that a run of it
 * waits for an engine first, and where it goes, as the page that shows it hands it to the run (`Session.runSteps`).
 */
export interface CallCheck extends CheckResult {
  /** Who would run it, or refuses it as it is; none where nothing would. */
  runs?: ModelOnBackend
  note?: string
  waits?: EngineWait
  shown?: StepPlaces
  /** For a call of a run, what changed where it costs money the person did not agree to, and what takes it now, where `why` does not name that. */
  dearer?: { why: string; to?: string }
  /** Its requests to a platform that tells no price, one for each. */
  unpriced?: Unpriced[]
  /** What of `cost` moves by itself, at a model with a price by the hour. */
  hourly?: Hourly[]
  /** The model and the engine of this machine that would run it, to ask for just that. */
  here?: Required<Pick<TaskCall, 'model' | 'on'>>
  /** It would not run now, but may in a moment, as what may take it is still starting. */
  starting?: true
  /** It would not run now: how the engine here stands that would do it. */
  lacks?: Lack
}

/** `checked`, for `count` pictures in place of one. */
const times = <C extends CheckResult>(checked: C, count = 1): C =>
  checked.cost ? { ...checked, cost: { ...checked.cost, amount: checked.cost.amount * count } } : checked

/** A plugin's credentials as the page sees them, their values, and the title of the first one it needs that is missing. */
export interface PluginCredentials {
  fields: CredentialInfo[]
  values: Credentials
  missing?: string
}

/** Why no model takes a task (`#choose`), as the check of one answers it: `starting` when one may take it in a moment. */
const refusal = (why: Error, lacks?: Lack): CallCheck => ({
  ok: false,
  reason: worded(why).message,
  ...(why instanceof Starting ? { starting: true } : lacks === undefined ? {} : { lacks }),
})

/** A catalog that offers nothing, saying why. */
export const nothing = (problem: string): BackendCatalog => ({
  ready: false,
  problem,
  models: [],
  capabilities: [],
  vaes: [],
  loras: [],
  samplers: [],
  schedulers: [],
  controls: [],
})

/**
 * Why model field `f` cannot be a recipe's beside `taken`, the ids of the fields before it, and `recipeFields`, those of
 * its plugin's recipe fields; undefined when it can.
 */
function fieldClash(f: ModelField, taken: ReadonlySet<string>, recipeFields: readonly string[]): string | undefined {
  // A plugin's host code is not held to the types, and the inspector labels the field's control with its title.
  if (typeof f.title !== 'string') return 'its title is not text'
  if (recipeFields.includes(f.id))
    return `a recipe field of the plugin has its id, and their values share recipe.plugins[<plugin>]: rename one`
  if (taken.has(f.id)) return 'another field of the model has its id: give each its own'
  return recipeFieldProblem(f.field)
}

/** What each way a model is shown a selection stands in for: a task it takes no mask for. */
const STANDS_FOR = { redraw: 'inpaint', extend: 'inpaint', erase: 'erase' } as const
type Shows = keyof typeof STANDS_FOR
const SHOWS = Object.keys(STANDS_FOR) as Shows[]

/** Why model `m` cannot be shown a selection as it says, naming the field; undefined when it can, or is shown none. */
function selectionProblem({ selection }: ModelChoice): string | undefined {
  for (const name of SHOWS) {
    // A plugin's host code is not held to the types.
    const way = selection?.[name] as Partial<Record<keyof SelectionWay, unknown>> | null | undefined
    if (way === undefined) continue
    if (way?.as !== 'fill' && way?.as !== 'outline') return `selection.${name}.as: write fill or outline`
    if (typeof way.colour !== 'string' || !/^#[0-9a-f]{6}$/i.test(way.colour)) return `selection.${name}.colour: write it as #rrggbb`
    if (typeof way.words !== 'string') return `selection.${name}.words: write a text`
  }
  return undefined
}

type FamilyFacts = Pick<ModelFamily, 'samplingDefaults' | 'promptLanguages'>
type FileFacts = Pick<BackendModel, 'family' | 'repo' | 'promptLanguages'> & { starts: SamplingSource[] }

/** What to start from, as a plugin, a worker or a model's card may give it. */
type SamplingSource = { [K in keyof ModelStart]?: unknown } | undefined

/**
 * `model` with what a new recipe of it starts from: of each setting the first value that `sources` give, best first, and
 * that it and the recipe can use, as a plugin or worker may report arbitrary data. The sampler and schedule are those of
 * the source whose steps are used: what suits 25 steps spoils the 4 that the card of a fast model states.
 */
function withSampling(
  model: ModelChoice,
  catalog: Pick<BackendCatalog, 'samplers' | 'schedulers'>,
  sources: SamplingSource[],
): ModelChoice {
  if (sources.every((s) => s === undefined)) return model
  const { samplingDefaults: _, ...rest } = model
  const controls = samplingControls(model, catalog)
  const kept: ModelStart = {}
  let timed: SamplingSource
  for (const key of ['steps', 'cfg'] as const) {
    const range = controls[key]
    if (!range) continue
    for (const source of sources) {
      const value = source?.[key]
      if (typeof value !== 'number' || !Number.isFinite(value) || value < range.min || value > range.max) continue
      if (key === 'steps' && !Number.isInteger(value)) continue
      kept[key] = value
      if (key === 'steps') timed = source
      break
    }
  }
  const sampler = controls.sampler?.find((id) => id === timed?.sampler)
  const scheduler = controls.scheduler?.find((id) => id === timed?.scheduler)
  if (sampler && scheduler) Object.assign(kept, { sampler, scheduler })
  const negative = sources.map((s) => s?.negative).find((n) => typeof n === 'string' && n.length <= 500)
  // At CFG 1 the words to avoid are not read at all.
  if (
    typeof negative === 'string' &&
    controls.cfg &&
    (kept.cfg === undefined || kept.cfg > 1) &&
    model.takes?.includes('negative') !== false
  )
    kept.negative = negative
  const pixels = sources.map((s) => s?.pixels).find((n) => Number.isInteger(n) && Number(n) >= 64 ** 2 && Number(n) <= 4096 ** 2)
  if (typeof pixels === 'number' && !model.limits?.sizes?.length && model.takes?.includes('size') !== false) kept.pixels = pixels
  return Object.keys(kept).length ? { ...rest, samplingDefaults: kept } : rest
}

/** `m`, of a catalog whose models can do `all` unless they say, shown a selection only for what it cannot do itself. */
function doesItself(m: ModelChoice, all: Capability[]): ModelChoice {
  if (!m.selection) return m
  const selection = { ...m.selection }
  for (const name of SHOWS) if ((m.capabilities ?? all).includes(STANDS_FOR[name])) delete selection[name]
  return { ...m, selection }
}

/**
 * `catalog`, or, when one of its models has a tier that is no 质量 level (`unmappedTier`), a field of its own that no
 * recipe can hold (`fieldClash`) or a selection no picture can be marked with (`selectionProblem`), one that offers
 * nothing and names it: the app could neither name that tier nor compare it, nor show that field or mark, so the plugin
 * is told at once rather than its users later. A model's fields keep their values beside each other and beside its
 * plugin's `recipeFields` (by their ids, `recipeFields`), so no two may share an id. The card says what a person can do
 * about it; `fix`, for the log, tells the plugin's author what to change.
 */
function accepted(catalog: BackendCatalog, recipeFields: readonly string[]): { kept: BackendCatalog; fix?: string } {
  const refused = (problem: string, fix: string) => ({ kept: { ...catalog, ...nothing(problem) }, fix })
  for (const control of catalog.controls) {
    if ((control.matchSize !== undefined && control.matchSize !== true) || (control.fullRange !== undefined && control.fullRange !== true))
      return refused(
        `控制模型「${control.name}」的约束无法识别，请更新插件`,
        `control ${control.name}: invalid size or schedule constraint`,
      )
  }
  for (const m of catalog.models) {
    const tier = unmappedTier(m)
    if (tier !== undefined) {
      const to = `${QUALITY_LEVEL_IDS.slice(0, -1).join(', ')} or ${QUALITY_LEVEL_IDS.at(-1)}`
      return refused(
        `模型「${m.name}」的质量「${tier}」无法识别：需要更新插件`,
        `the tier "${tier}" of model "${m.name}" is no 质量 level: map it in levels to ${to}`,
      )
    }
    const taken = new Set<string>()
    for (const f of m.fields ?? []) {
      const problem = fieldClash(f, taken, recipeFields)
      taken.add(f.id)
      // A title that is not text names nothing, so the field is named by its id.
      const title = typeof f.title === 'string' ? f.title : f.id
      if (problem !== undefined)
        return refused(`模型「${m.name}」的参数「${title}」无法识别：需要更新插件`, `the field "${f.id}" of model "${m.name}": ${problem}`)
    }
    if (m.creative !== undefined) {
      const declared = creativeToolsSchema.safeParse(m.creative)
      const allowed = m.capabilities ?? catalog.capabilities
      const supports =
        declared.success &&
        (!m.creative.layout ||
          m.creative.layout.modes.every((mode) =>
            allowed.includes(mode === 'generate' ? 'text-to-image' : mode === 'reference' ? 'references' : 'image-to-image'),
          )) &&
        (!m.creative.transparent || allowed.includes('text-to-image') || allowed.includes('image-to-image')) &&
        (!m.creative.background || allowed.includes('references')) &&
        (!m.creative.motion || allowed.includes('text-to-video') || allowed.includes('image-to-video')) &&
        (!m.creative.drawing || allowed.includes('control')) &&
        (!m.creative.studio || supportsStudio(m.creative.studio, allowed))
      if (!supports) return refused(`模型「${m.name}」的创作工具与能力不匹配，请更新插件`, `model ${m.name}: invalid creative tools`)
    }
    const problem = selectionProblem(m)
    if (problem !== undefined) return refused(`模型「${m.name}」的选区设置无法识别：需要更新插件`, `model "${m.name}": ${problem}`)
  }
  return {
    kept: {
      ...catalog,
      models: catalog.models.map((m) => doesItself(withSampling(m, catalog, [m.samplingDefaults]), catalog.capabilities)),
    },
  }
}

/** An old worker mixed its file configuration with family advice. Neither can be attributed to another copy of the file. */
function workerModel({ rawSampling, ...model }: ModelChoice & Pick<BackendModel, 'rawSampling' | 'repo' | 'carriedBy'>) {
  if (rawSampling || model.fixed || model.opensInEngine || !(model.sha256 || model.family || model.identity || model.repo)) return { model }
  const { samplingDefaults, promptLanguages: _languages, ...known } = model
  return { model: known, merged: samplingDefaults }
}

/**
 * Of the people who brought model `m` in a file of theirs, those a server's worker names to this kernel
 * (`BackendModel.carriedBy`), which a machine's catalog carries along with the model; undefined for one no one brought.
 */
const carriersOf = (m: ModelChoice): readonly string[] | undefined =>
  'carriedBy' in m && Array.isArray(m.carriedBy) ? m.carriedBy.filter((a): a is string => typeof a === 'string') : undefined

function supportsStudio({ kind, video, audio }: StudioTool, allowed: Capability[]) {
  if (
    video &&
    ![
      'reference',
      'portrait',
      'track',
      'videoEdit',
      'remake',
      'separate',
      'retarget',
      'lip',
      'align',
      'pins',
      'grade',
      'matte',
      'clean',
      'keyer',
      'scene3d',
    ].includes(kind)
  )
    return false
  if (audio && !['direct', 'reference', 'separate', 'lip', 'videoEdit', 'remake', 'retarget', 'align', 'voice'].includes(kind)) return false
  switch (kind) {
    case 'voice':
      return allowed.includes('studio-audio')
    case 'align':
    case 'separate':
      return !!audio && allowed.includes('studio-audio')
    case 'fusion':
    case 'annotate':
      return allowed.includes('references')
    case 'direct':
      return allowed.includes('image-to-video')
    case 'reference':
      return allowed.includes('references') && allowed.includes('text-to-video')
    case 'pins':
    case 'clean':
    case 'keyer':
    case 'matte':
    case 'tween':
    case 'videoEdit':
    case 'remake':
    case 'spatial':
    case 'retarget':
    case 'lip':
    case 'track':
    case 'move':
      return allowed.includes('studio-video')
    case 'scene3d':
    case 'grade':
    case 'portrait':
      return allowed.includes('studio-image') && allowed.includes('studio-video')
    case 'model3d':
    case 'ink':
    case 'vector':
    case 'tryon':
    case 'manga':
    case 'ocr':
    case 'retype':
    case 'concept':
    case 'colorize':
    case 'layerd':
    case 'layered':
    case 'relight':
      return allowed.includes('studio-image')
  }
}

/** A recipe's model and sampling in a request's terms. */
const sampling = (r: Recipe) => ({
  prompt: r.prompt,
  negative: sentWords(r, r.negative),
  model: r.model,
  tier: r.tier,
  vae: r.vae,
  loras: r.loras,
  sampler: r.sampler,
  scheduler: r.scheduler,
  steps: r.steps,
  cfg: r.cfg,
  shift: r.shift,
})

/** A change of engine capabilities can activate a design the person never agreed to send. */
export const designKey = ({ prompt, creation }: Pick<GenerateRequest, 'prompt' | 'creation'>): string =>
  createHash('sha256')
    .update(JSON.stringify([prompt, creation]))
    .digest('hex')

function checkDesign(job: Job, request: GenerateRequest): void {
  if (job.bound?.design && job.bound.design !== designKey(request)) throw new RunFailure('模型支持的创作设置已变，请重新确认制作计划')
}

/** Whether a run of `model` where `catalog` is may cost money: it has a price there, or it is a platform, which may charge and name none. */
const charges = ({ cloud, models }: BackendCatalog, model: string): boolean =>
  cloud === true || !!models.find((m) => m.id === model)?.prices?.length

/**
 * The request for picture `index` of a job: the recipe in the backend's terms, and the input pictures as files.
 * A fixed seed counts up from picture to picture, so a run of several gives different pictures that can be made again.
 */
export function requestFor(
  job: Job,
  index: number,
  catalog: BackendCatalog | { controls: BackendCatalog['controls']; offering?: Offering; on?: string | undefined },
  assetPath: (asset: string) => string | null,
  dir: string,
): GenerateRequest {
  const r = job.recipe
  const path = (input: Pick<Input, 'asset'>) => {
    const file = assetPath(input.asset)
    if (!file) throw new Error('找不到输入图片：重新连接或断开')
    return file
  }
  const role = (name: Input['role']) => job.inputs.find((i) => i.role === name)
  const [init, control, first, last] = [role('init'), role('control'), role('first'), role('last')]
  const references = job.inputs.filter((i) => i.role === 'reference')
  const info = 'models' in catalog ? catalog : catalog.offering
  const on = 'models' in catalog ? undefined : catalog.on
  const plan = creativePlan(info, r, job.inputs, on)
  const studio = plan.creation?.studio
  const active = studio && r.creation?.studio
  const geometry = active ? studioNativeSize(active) : r
  const adapter = control && (r.control.adapter || plan.control?.id || controlFor(info, r.model, catalog.controls, on, r.control.kind)?.id)
  if (control && !adapter) throw new Error('当前引擎没有可用的 ControlNet')
  const plugins = withoutLegacyDesign(currentValues(r))
  const speech = r.output === 'audio' && !r.creation?.studio && r.speech
  const reader = speech ? info?.models.find((m) => m.id === r.model && (!('backend' in m) || m.backend === speech.backend)) : undefined
  const values = speech && plugins?.[speech.plugin]
  let params: GenerateRequest['params']
  if (values) {
    for (const { id, field } of reader?.fields ?? []) {
      const value = values[id]
      const text = (id === 'voice' || id === 'emotion') && (field.type === 'choice' || field.type === 'text') && typeof value === 'string'
      const number = (id === 'speed' || id === 'pauseMs' || id === 'breath') && field.type === 'number' && typeof value === 'number'
      if (text || number) (params ??= {})[id] = value
    }
  }
  return {
    kind: r.output,
    ...(speech && { task: 'text-to-speech' }),
    ...(params && { params }),
    ...sampling(r),
    prompt: plan.prompt,
    ...(plan.creation && { creation: plan.creation }),
    ...(active && { media: active.media.map(path) }),
    ...(active &&
      studio?.kind === 'scene3d' && {
        meshes: studio.objects.map((_, i) => {
          const file = assetPath(active.media[i]!.mesh!)
          if (!file) throw new Error('找不到场景的三维模型，请重新选择带模型的成品')
          return file
        }),
      }),
    seed: r.seed === null ? null : (r.seed + index) % 2 ** 32,
    width: geometry.width,
    height: geometry.height,
    ...(r.output !== 'image' &&
      geometry.duration !== undefined &&
      (!speech || reader?.takes?.includes('duration')) && { duration: geometry.duration }),
    ...(r.output === 'video' && { fps: geometry.fps ?? r.fps }),
    ...(init ? { init: { path: path(init), strength: r.strength } } : {}),
    ...(references.length ? { references: references.map(path) } : {}),
    ...(control && adapter
      ? {
          control: {
            adapter,
            kind: r.control.kind,
            path: path(control),
            strength: r.control.strength,
            start: r.control.start,
            end: r.control.end,
          },
        }
      : {}),
    ...(first ? { firstFrame: path(first) } : {}),
    ...(last ? { lastFrame: path(last) } : {}),
    ...(!speech && plugins && Object.keys(plugins).length ? { plugins } : {}),
    dir,
  }
}

/**
 * One engine call of an edit step at `size`: its picture, and mask if any, are files in `dir`; it writes into `dir/out`.
 * With `adapter`, the picture is also its own control image, of the kind `o.control` asks for.
 */
function editRequest(recipe: Recipe, o: EngineAsk, size: Size, mask: boolean, dir: string, adapter?: string): GenerateRequest {
  const init = join(dir, 'init.png')
  return {
    kind: 'image',
    ...sampling(recipe),
    // A step that says nothing of its own draws the picture's words.
    prompt: sentWords(recipe, o.prompt),
    seed: o.seed,
    width: size.width,
    height: size.height,
    init: { path: init, strength: o.strength },
    ...(mask ? { mask: join(dir, 'mask.png') } : {}),
    ...(adapter && o.control
      ? { control: { adapter, kind: o.control.kind, path: init, strength: o.control.strength, start: 0, end: 1 } }
      : {}),
    dir: join(dir, 'out'),
  }
}

/**
 * An engine's refusal `reason` of a redraw's pass of `pass`, a region or a tile scaled to the model rather than the
 * picture of `size` the person set: the size it gives is named for what it is, 「显存不足：重绘区域 2400×1728 超过 4 MP」,
 * as beside the picture's own size it reads as a mistake.
 */
function ofPass(reason: string, pass: Size, size: Size): string {
  if (pass.width === size.width && pass.height === size.height) return reason
  const named = `${pass.width}×${pass.height}`
  return reason.includes(named) ? reason.replace(named, `重绘区域 ${named}`) : `重绘区域 ${named}：${reason}`
}

/**
 * `request` with its pictures as an engine that reads colours alone takes them (`plainInputs`): one that is see-through
 * or turned by its EXIF is written anew into the request's folder, and the request names that file.
 */
async function withPlainInputs(request: GenerateRequest): Promise<GenerateRequest> {
  const { mask, ...pictures } = request
  const written = new Map<string, string>()
  // One after another: each is in memory whole, and a request may follow several photos.
  for (const file of new Set(inputsOf(pictures).filter(isPictureAsset))) {
    // The lightweight SD.cpp builds need not ship the optional WebP decoder.
    const plain = await plainPicture(file, request.creation?.studio?.kind !== 'fusion')
    if (!plain) continue
    const to = join(request.dir, `plain-${written.size}.png`)
    await writeFile(to, plain)
    written.set(file, to)
  }
  return { ...mapInputs(pictures, (file) => written.get(file) ?? file), ...(mask === undefined ? {} : { mask }) }
}

/** What `call` does, in words for the user: filling new margins is a redraw to a model, but 扩图 to the person. */
const verbOf = ({ task, extend }: Pick<TaskCall, 'task' | 'extend'>): string => capabilityVerb(extend ? 'outpaint' : task)

/** Why `model` cannot redraw a picture, all of it, only where a mask lets through or its new margins, or null when it can. */
function redrawBlocker(catalog: BackendCatalog, model: string, masked: boolean, extend?: boolean): string | null {
  const task = masked ? 'inpaint' : 'image-to-image'
  return capabilitiesOf(catalog, model).includes(task) ? null : `当前模型不能${verbOf({ task, extend })}`
}

/** `wanted` when the backend lists it or lists none, else the first it lists. */
const listed = (list: string[], wanted: string) => (list.length === 0 || list.includes(wanted) ? wanted : (list[0] ?? wanted))

/** The quality a task in a picture of `recipe` is asked at on `model`: a tier is the recipe's model's; another starts from its own. */
const tierOn = (model: ModelChoice, recipe: Recipe) => (model.id === recipe.model ? recipe.tier : (model.tiers[0] ?? ''))

/** How `model` is shown the selection of `call` in place of a mask; undefined for one its result goes back through. */
function shownIn(model: ModelChoice, { task, extend }: Pick<TaskCall, 'task' | 'extend'>): Shown | undefined {
  const margins = task === 'inpaint' && extend && model.selection?.extend
  if (margins) return { ...margins, margins: true }
  // An instruction speaks of what is there, which the model has to see, so its selection is not marked.
  if (task === 'instruct-edit') return hintsAt(model) ? {} : undefined
  const way = shownFor(model, task)
  return way && task === 'erase' ? { ...way, erased: true } : way
}

/** The request for a task on `model` of `catalog`, writing into `dir`. */
function taskRequest(call: TaskCall, catalog: BackendCatalog, model: ModelChoice, dir: string): GenerateRequest {
  const r = call.recipe
  return {
    kind: call.kind ?? 'image',
    ...sampling(r),
    tier: tierOn(model, r),
    // A VAE, LoRAs and sampler name things of the recipe's model and backend; another model starts from its own.
    ...(model.id === r.model
      ? {}
      : {
          negative: '',
          vae: '',
          loras: [],
          sampler: listed(catalog.samplers, r.sampler),
          scheduler: listed(catalog.schedulers, r.scheduler),
        }),
    model: model.id,
    task: shownFor(model, call.task) ? 'instruct-edit' : call.task,
    prompt: call.prompt ?? '',
    seed: call.seed ?? null,
    width: call.width,
    height: call.height,
    ...(call.duration === undefined ? {} : { duration: call.duration }),
    ...(call.media ? { media: call.media } : {}),
    ...(call.inputPictures === undefined ? {} : { inputPictures: call.inputPictures }),
    ...(call.references ? { references: call.references } : {}),
    ...(call.params ? { params: call.params } : {}),
    dir,
  }
}

/**
 * Whether an edit step that sent `request`, its card's recipe being `before`, would send the same with that being `now`:
 * what the request took nothing of (`taskRequest`, `editRequest`) may have changed. `own` when the step names its model.
 */
export function drawsAlike(request: NonNullable<PaidRequest['request']>, before: Recipe, now: Recipe, own: boolean): boolean {
  // A task on another model than the card's has that model's own quality, VAE and LoRAs.
  const apart = request.task !== undefined && request.model !== before.model && request.model !== now.model
  // A plugin puts the card's prompt where it likes, and something of its own in the place of an empty one.
  const prompt = before.prompt.trim()
  const worded =
    !prompt || [request.prompt, ...Object.values(request.params ?? {})].some((v) => typeof v === 'string' && v.includes(prompt))
  const taken: (keyof Recipe)[] = [
    'sampler',
    'scheduler',
    'steps',
    'cfg',
    'shift',
    ...(worded ? (['prompt'] as const) : []),
    ...(apart ? [] : (['negative', 'tier', 'vae', 'loras'] as const)),
    ...(own && (apart || request.task === undefined) ? [] : (['model'] as const)),
  ]
  return taken.every((key) => equal(before[key], now[key]))
}

/**
 * `value` as a page may show it: every string that is a path, alone or after an id's prefix, cut to its file name,
 * which is all a page needs to tell the files apart, and every occurrence of one of `secrets` masked. A string equal to
 * one in `keep` is the user's own words, such as the description, which may well start with a slash; it is kept by
 * value, as a backend's own form of the request puts those words under keys of its own, such as ComfyUI's `text`.
 */
function redacted(value: unknown, secrets: string[], keep: ReadonlySet<string>): unknown {
  if (typeof value === 'string') {
    if (keep.has(value)) return value
    const name = (path: string) => path.split(/[\\/]/).findLast((part) => part !== '') ?? ''
    const found = pathIn(value)
    return masked(found ? `${found.prefix}${name(found.path)}` : value, secrets)
  }
  if (Array.isArray(value)) return value.map((v) => redacted(v, secrets, keep))
  if (typeof value !== 'object' || value === null) return value
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redacted(v, secrets, keep)]))
}

/** How long a run waits, in ms, for a backend that is still starting before it gives up. */
const START_WAIT_MS = 20_000
/** How long the budget gate waits, in ms, for a backend that is still starting to say what a run on it costs. */
const PRICE_WAIT_MS = 30_000
/** An estimate stops short of done: a run that takes longer than usual should not sit at 100 %. */
const ESTIMATE_CAP = 0.95
/** How often, in ms, the estimated progress of a run whose backend tells none moves on. */
const TICK_MS = 1000

/**
 * Progress for a request that reports none of its own share: estimated from the time since it started against how
 * long the model usually takes, when the model says.
 */
export function estimated(p: Progress, elapsedSeconds: number, typicalSeconds: number | undefined, last: number): RunProgress {
  if (p.fraction !== undefined) return { ...p, fraction: p.fraction }
  if (!typicalSeconds) return { ...p, fraction: last }
  const fraction = Math.max(last, Math.min(ESTIMATE_CAP, elapsedSeconds / typicalSeconds))
  if (p.etaSeconds !== undefined) return { ...p, fraction }
  // Past the usual time, the time left would read as nearly done for as long as the run takes; it says it is late.
  if (elapsedSeconds >= typicalSeconds) return { ...p, fraction, overdue: true }
  return { ...p, fraction, etaSeconds: typicalSeconds - elapsedSeconds }
}

/** What a request made, refused when it made nothing or wrote outside its folder, which the app would then read. */
function validOutputs(made: Made, dir: string): Made {
  if (!made.outputs.length) throw new Error('引擎没有返回结果')
  const inside = (file: string | undefined) => file === undefined || resolve(file).startsWith(resolve(dir) + sep)
  if (!inside(made.mesh) || !made.outputs.every((o: Output) => inside(o.file) && inside(o.kind === 'video' ? o.poster : undefined))) {
    throw new Error('引擎返回的结果位置不对')
  }
  return made
}

/** Where each person's choices of where models run are kept, by model id: their own preference (`PersonStore`). */
export interface RunsOnStore {
  /** As last saved, a save still under way included. */
  get(account: string): Record<string, string>
  save(account: string, choices: Record<string, string>): Promise<void>
  /**
   * A server's, whose people's pages are sent their choices: it keeps none of a model whose id holds a path no backend
   * knows, as one from before the server's ids were path-free does (`#rekeyPerson`).
   */
  pathFree?: boolean
}

/** One person's part: the backend each model runs on as they chose it, by model id, and their last key check of each. */
interface Person {
  choices: Record<string, string>
  /** By backend, with a fingerprint of the credentials it checked. */
  keyChecks: Map<string, { of: string; check: KeyCheck }>
  /**
   * By backend, the fingerprint of the key the kernel last asked about on its own, so that a key is asked once while it
   * stays: a key put back after another was saved is asked about again, as `keyChecks` holds only the other's check.
   */
  asked: Map<string, string>
}

/** How a backend's choices of one kind are named: by the id recipes name each by, and the other way. */
interface Names {
  /** The backend's own id of each. */
  own: Map<string, string>
  /** The id recipes name each by, for that id and every id a recipe made before may name it by (`formerRefs`). */
  current: Map<string, string>
}

/**
 * A model no engine or platform offers, thrown where a request of it is made ready (`#ready`): its picture lacks the
 * model, which is not a fault of the step or backend that asked (`StepCheck.cause`).
 */
export class ModelMissing extends Error {
  override name = 'ModelMissing'
}

/** What is said of an engine that is still starting, unless it tells what it is busy with. */
export const STARTING = '正在启动引擎'

/**
 * What a request needs is still starting, an engine or the plugin asked: it is there in a moment, so nothing failed and
 * nothing is asked of the person (`StepCheck.cause`).
 */
export class Starting extends KernelError {
  constructor(message = STARTING) {
    super('unavailable', message)
  }
}

/** A worker lookup found no job under a saved key. Recovery leaves the unsubmitted request in the queue. */
export class Unsubmitted extends Error {}

export class Backends {
  /** Each backend's catalog as it reported it, in its own ids. */
  readonly #reportedCatalogs = new Map<string, BackendCatalog>()
  /**
   * Each backend's catalog with its models, LoRAs, VAEs and ControlNets named as recipes name them (`modelRef`), so one
   * file is one choice whichever backend runs it. Everything but the requests sent to a backend (`#inOwnIds`) goes by
   * these.
   */
  readonly #catalogs = new Map<string, BackendCatalog>()
  readonly #names = new Map<string, Record<ChoiceKind, Names>>()
  /** Models whose id changed while a backend was chosen for them, by the id they had, so a recipe follows that backend. */
  readonly #renamed = new Map<string, string>()
  /** The backends that have reported at least once, or dropped out before they did: none of them is starting. */
  readonly #reported = new Set<string>()
  /** Each backend's library as it reported it, before its update policy is applied (`#shownLibrary`). */
  readonly #libraries = new Map<string, LibraryState>()
  /** The backends whose catalog came with an `edit` (`catalog`), which a page offers to open a request in. */
  readonly #edits = new Set<string>()
  /** The engine builds an `auto` policy has started updating, by backend and item, so each is started once. */
  readonly #autoUpdated = new Set<string>()
  /** The key checks under way, by account, backend and key (`checkKey`). */
  readonly #checking = new Map<string, Promise<KeyCheck>>()
  /** Each person's choices and key checks, by account, read from `#runsOn` when they are first needed. */
  readonly #people = new Map<string, Person>()
  #runsOn: RunsOnStore = { get: () => ({}), save: async () => undefined }
  /** The models the open project carries the file of (`Recipe.source`), which everyone in it is offered (`carriedIn`). */
  #carried: () => ReadonlySet<string> = () => new Set()
  /** Whose keys and choices a call that names no account uses (`Backends` constructor). */
  readonly #unnamed: string | undefined
  readonly #updates: (backend: string) => UpdatePolicy
  /** The app's model library, which tells the hash and family of a model whose file a backend names. */
  #files: LibraryEntry[] = []
  /** What is known of the models of each family, by family. */
  #families: ReadonlyMap<string, FamilyFacts> = new Map()
  #sheets: readonly Contribution<'modelSheets'>[] = []
  /** Runs waiting for a backend to start, woken whenever a catalog arrives. */
  readonly #waiting = new Set<() => void>()
  readonly #changed: (info: BackendInfo) => void
  /** What an engine or the system said, as a page may show it (`shownWith`). */
  readonly #shown: (said: string) => string
  readonly #credentials: (plugin: string, account: string | undefined) => PluginCredentials
  #declared: DeclaredBackend[] = []
  /** How to reach the plugins' backends, once the plugins are found. */
  #plugins: BackendCalls | null = null
  /** How to reach each backend of a remote machine: its machine's proxy. */
  readonly #proxies = new Map<string, BackendCalls>()
  /**
   * Every request leaves for the backend it goes to, its plugin's host or its machine's proxy, as `#handed` gives it,
   * whichever of the kernel's paths made it. `describe` only names the pictures, which go by their own names.
   */
  readonly #calls = {
    check: async (backend, request, credentials, verify?: () => void) => {
      const to = this.#to(backend)
      const input = await this.#handed(backend, request)
      verify?.()
      return to.check(backend, input, credentials)
    },
    describe: (backend, request) => this.#to(backend).describe(backend, this.#inOwnIds(backend, request)),
    generate: async (backend, request, call, verify?: () => void) => {
      const to = this.#to(backend)
      const input = await this.#handed(backend, request)
      verify?.()
      return to.generate(backend, input, call)
    },
    balance: (backend, credentials) => this.#to(backend).balance(backend, credentials),
    checkKey: async (backend, credentials) => (await this.#to(backend).checkKey?.(backend, credentials)) ?? false,
    libraryCall: (backend, method, args) => this.#to(backend).libraryCall(backend, method, args),
    taken: async (backend, state) => this.#to(backend).taken?.(backend, state),
  } satisfies BackendCalls
  readonly #requests: Pick<RequestFolders, 'root' | 'folder'>
  readonly #health: Pick<ProviderHealth, 'record'> | undefined
  readonly #logWarning: (plugin: string, message: string) => void
  /** Why each backend's catalog was refused, as last logged (`accepted`). */
  readonly #refusals = new Map<string, string>()
  /** The id a worker's clients know a choice of no file by whose own id holds a path (constructor). */
  readonly #naming: ((backend: string, id: string) => string) | undefined
  readonly #upright: (file: string) => Promise<string>
  readonly #history: Pick<RunHistory, 'begin' | 'list' | 'devices'> | undefined

  /**
   * `credentials` are what a plugin's backends sign in with for an account. A call that names no account, as a worker's
   * or a run kept from before accounts were named, is `unnamed`'s: the owner's on a single-user kernel, where everything
   * is theirs; null on a server's, where it then has no one's keys and no one's choices. `logWarning` puts a
   * line about a plugin in the app's log, under that plugin. A worker gives `naming`, the id its clients know a choice
   * of no file by when its own id holds a path, such as a workflow's `workflow:/home/…/a.json`: their recipes and the
   * lists they show would carry the machine's paths otherwise. `upright` answers which file to hand on for one of a
   * project's pictures (`upright.ts`).
   */
  constructor(
    credentials: (plugin: string, account: string | undefined) => PluginCredentials,
    changed: (info: BackendInfo) => void,
    requests: Pick<RequestFolders, 'root' | 'folder'>,
    health?: Pick<ProviderHealth, 'record'>,
    updates: (backend: string) => UpdatePolicy = () => 'notify',
    unnamed: string | null = OWNER,
    logWarning: (plugin: string, message: string) => void = () => undefined,
    naming?: (backend: string, id: string) => string,
    upright: (file: string) => Promise<string> = async (file) => file,
    shown: (said: string) => string = (said) => shownSaid(said, []),
    history?: Pick<RunHistory, 'begin' | 'list' | 'devices'>,
  ) {
    this.#history = history
    this.#shown = shown
    this.#upright = upright
    this.#naming = naming
    this.#logWarning = logWarning
    this.#unnamed = unnamed ?? undefined
    this.#updates = updates
    this.#credentials = credentials
    this.#changed = changed
    this.#requests = requests
    this.#health = health
  }

  /** The backends the plugins declare, and how to reach them, once the plugins are found; machines' stay as they are. */
  attach(declared: DeclaredBackend[], calls: BackendCalls): void {
    this.#declared = [...declared, ...this.#declared.filter((d) => this.#proxies.has(d.id))]
    this.#plugins = calls
    // When the plugins declare no backend, none is starting from now, and no catalog will come to rekey.
    this.#rekey()
    this.#emit()
  }

  /**
   * Whether backend `backend` of plugin `plugin` is turned on and has said it runs at a cloud provider. One of a plugin
   * turned off, or one that has not said yet, may run an engine on a machine.
   */
  inCloud(plugin: string, backend: string): boolean {
    return this.#declared.some((d) => d.id === backend && d.plugin === plugin) && !!this.#catalogs.get(backend)?.cloud
  }

  /** Who makes what `call` asks for, as an AI label names it: the plugin of the platform it runs on, else the app. */
  producer(call: TaskCall): string {
    // A model named runs where it stands, also when its catalog has no such task by name, as with a masked redraw.
    const chosen = call.model ? undefined : this.#choose(call)
    const on = call.model && (call.on ?? this.#placeOf(call.model, call.account))
    const backend = on || (chosen && isChosen(chosen) ? chosen.ready.backend : undefined)
    return (backend !== undefined && this.#catalogs.get(backend)?.cloud && this.pluginOf(backend)) || APP
  }

  /** What backend `backend` last reported of itself, as its plugin sent it; undefined before it did. */
  reported(backend: string): BackendCatalog | undefined {
    return this.#reportedCatalogs.get(backend)
  }

  /**
   * Adds, or replaces, a backend of a remote machine, reached through `calls`, its machine's proxy, with what it offers
   * now: the proxy declares it with its last known catalog at once, so no run waits for it as for one starting.
   */
  declare(backend: DeclaredBackend & { machine: string }, calls: BackendCalls, catalog: BackendCatalog, edits = false): void {
    this.#declared = [...this.#declared.filter((d) => d.id !== backend.id), backend]
    this.#proxies.set(backend.id, calls)
    this.catalog(backend.id, catalog, edits)
  }

  /**
   * Takes a machine's backend away. With `forget`, as when the machine itself is removed, the models chosen to run on
   * it go back to running where the app finds them.
   */
  undeclare(backend: string, forget = false): void {
    this.#declared = this.#declared.filter((d) => d.id !== backend)
    this.#proxies.delete(backend)
    this.#reportedCatalogs.delete(backend)
    this.#edits.delete(backend)
    this.#unify(backend)
    this.#reported.delete(backend)
    this.#libraries.delete(backend)
    for (const [account, person] of forget ? this.#people : []) {
      if (!Object.values(person.choices).includes(backend)) continue
      person.choices = Object.fromEntries(Object.entries(person.choices).filter(([, chosen]) => chosen !== backend))
      this.#keep(account, person)
    }
    this.#emit()
  }

  /**
   * Keeps where each model runs now that has only one place, as each person chose it: a machine added next may offer it
   * too, and the model would then wait for them to pick one. One that several offer is left, though only one of them can
   * run it now: nobody has run it there yet.
   */
  async pinPlaces(): Promise<void> {
    const models = new Set(this.#listed().flatMap((id) => this.#catalogs.get(id)?.models.map((m) => m.id) ?? []))
    // The owner's at least, who adds the machine.
    this.#person(OWNER)
    const saves = [...this.#people].map(([account, person]) => {
      const pinned = { ...person.choices }
      for (const model of models) {
        const place = this.#placeOf(model, account, false)
        if (place !== undefined) pinned[model] = place
      }
      person.choices = pinned
      return this.#runsOn.save(account, pinned)
    })
    this.#emit()
    await Promise.all(saves)
  }

  /**
   * The part of `account`, read from `#runsOn` when first asked for, its choices then brought up to date (`#rekey`).
   * One that names no account, nor `unnamed`, is no one's: no choice, no key check, kept nowhere.
   */
  #person(account: string | undefined): Person {
    const who = account ?? this.#unnamed
    if (who === undefined) return { choices: {}, keyChecks: new Map(), asked: new Map() }
    const known = this.#people.get(who)
    if (known) return known
    const person: Person = { choices: this.#runsOn.get(who), keyChecks: new Map(), asked: new Map() }
    this.#people.set(who, person)
    this.#rekeyPerson(who, person)
    return person
  }

  /**
   * Reads `account`'s choices again, as they changed where they are kept, as a server's gateway says: `#person` reads
   * them once. No choice made here is lost: each is saved as it is made, and `#runsOn` has it from then on.
   */
  reread(account: string): void {
    const person = this.#people.get(account)
    if (!person) return
    person.choices = this.#runsOn.get(account)
    this.#rekeyPerson(account, person)
    this.#emit()
  }

  /** Saves where `account`'s models run, for a change made outside a call that waits for it. */
  #keep(account: string, person: Person): void {
    this.#runsOn
      .save(account, person.choices)
      .catch((error: unknown) => console.warn(`[backends] could not save where models run: ${String(error)}`))
  }

  /** Whether `backend` can be reached yet: a machine's at once, a plugin's once the plugins are found. */
  #reachable(backend: string): boolean {
    return this.#proxies.has(backend) || this.#plugins !== null
  }

  /** How to reach `backend`: its machine's proxy, or its plugin's host. */
  #to(backend: string): BackendCalls {
    const to = this.#proxies.get(backend) ?? this.#plugins
    if (!to) throw new Starting()
    return to
  }

  /**
   * What `declared`'s plugin signs in with for `account`; none for a machine's, whose worker keeps its own. A call that
   * names no account signs in as `unnamed`, or with nothing.
   */
  #credentialsOf(declared: DeclaredBackend | undefined, account: string | undefined): PluginCredentials {
    return declared && declared.machine === undefined
      ? this.#credentials(declared.plugin, account ?? this.#unnamed)
      : { fields: [], values: {} }
  }

  /** Where each person's models run, as saved, and where a new choice of theirs is kept. */
  remember(runsOn: RunsOnStore): void {
    this.#runsOn = runsOn
    this.#people.clear()
    this.#emit()
  }

  /** How to tell the models the open project carries the file of, such as a dropped workflow's, which `info` offers. */
  carriedIn(carried: () => ReadonlySet<string>): void {
    this.#carried = carried
  }

  /** Runs `model` on `backend` from now on, for `account`, and keeps that. */
  async runOn(model: string, backend: string, account: string): Promise<void> {
    const declared = this.#declared.find((d) => d.id === backend)
    if (!declared) throw new KernelError('invalid', `找不到运行位置「${backend}」：在「运行于」中重选`)
    if (!this.#catalogs.get(backend)?.models.some((m) => m.id === model))
      throw new KernelError('invalid', `「${declared.name}」没有模型「${model}」`)
    const person = this.#person(account)
    person.choices = { ...person.choices, [model]: backend }
    this.#emit()
    await this.#runsOn.save(account, person.choices)
  }

  /**
   * Keeps where `model` runs for `account`, a run of it being queued, when that was taken as the only place that can run
   * it now of several that offer it: another becoming ready must neither move nor stop the run, nor ask about the next.
   */
  keepPlace(model: string, account: string | undefined): void {
    const [who, now] = [account ?? this.#unnamed, this.#now('model', model)]
    const person = this.#person(account)
    const place = this.#placeOf(model, account)
    if (who === undefined || place === undefined || Object.hasOwn(person.choices, now)) return
    if (this.#offering(now).length === 1 || this.#runsAt(place, now) !== 'here') return
    person.choices = { ...person.choices, [now]: place }
    this.#emit()
    this.#keep(who, person)
  }

  /** A backend's catalog changed; `null` when it is gone. `edits`: the backend has `edit`. */
  catalog(backend: string, catalog: BackendCatalog | null, edits = false): void {
    const recipeFields = this.#declared.find((d) => d.id === backend)?.recipeFields ?? []
    const { kept, fix } = catalog ? accepted(catalog, recipeFields) : { kept: null }
    if (kept) this.#reportedCatalogs.set(backend, kept)
    else this.#reportedCatalogs.delete(backend)
    if (kept && edits) this.#edits.add(backend)
    else this.#edits.delete(backend)
    this.#refused(backend, fix)
    // One whose plugin failed before it reported is not starting either, or the app would wait for it for ever.
    this.#reported.add(backend)
    this.#unify(backend)
    this.#rekey()
    for (const wake of this.#waiting) wake()
    this.#emit()
  }

  /**
   * Backend `backend`'s plugin's process starts again, after it stopped unasked or was restarted, turned on again or
   * updated: it has not reported since, so it is starting, as before its first report, rather than gone, which would
   * read as failed; runs on it wait for it as they do then. One that has not reported yet is starting already.
   */
  restarting(backend: string): void {
    if (!this.#reported.has(backend)) return
    this.#reportedCatalogs.delete(backend)
    this.#edits.delete(backend)
    this.#reported.delete(backend)
    this.#unify(backend)
    this.#emit()
  }

  /**
   * Logs why `backend`'s catalog was refused, under its plugin, once for each reason: a plugin reports its catalog again
   * whenever it changes, and its author needs the reason once, not a line each time.
   */
  #refused(backend: string, fix: string | undefined): void {
    if (this.#refusals.get(backend) === fix) return
    if (fix === undefined) {
      this.#refusals.delete(backend)
      return
    }
    this.#refusals.set(backend, fix)
    this.#logWarning(this.#declared.find((d) => d.id === backend)?.plugin ?? backend, `refused the catalog of ${backend}: ${fix}`)
  }

  /** `backend`'s catalog as recipes name its choices, from what it reported and what the library holds now. */
  #unify(backend: string): void {
    const reported = this.#reportedCatalogs.get(backend)
    if (!reported) {
      this.#catalogs.delete(backend)
      this.#names.delete(backend)
      return
    }
    const none = (): Names => ({ own: new Map(), current: new Map() })
    const names: Record<ChoiceKind, Names> = { model: none(), lora: none(), vae: none(), control: none() }
    const named = <C extends Choice>(choices: C[], { own, current }: Names): C[] =>
      choices.flatMap((c) => {
        const ref = modelRef(backend, !!reported.cloud, c, this.#files)
        // The own id stays a former one, so a request or a recipe naming it still reaches the backend.
        const opaque = c.file === undefined && c.fileName === undefined && ref === c.id && pathIn(ref) !== undefined
        const id = opaque && this.#naming ? this.#naming(backend, ref) : ref
        // A former id of a choice of no file that held a path is the one this worker listed it by then, which its clients'
        // recipes hold: a path-free id, such as a workflow's `workflow:a.json` for `workflow:/home/…/a.json`, is listed as it is.
        const naming = this.#naming
        const listedBefore =
          naming && c.file === undefined && c.fileName === undefined
            ? (c.formerIds ?? []).filter((f) => pathIn(f) !== undefined).map((f) => naming(backend, f))
            : []
        for (const former of [...formerRefs(backend, !!reported.cloud, c, this.#files), ...listedBefore])
          if (!current.has(former)) current.set(former, id)
        current.set(id, id)
        // Copies of one file that a backend lists apart are one model, run as the first it lists.
        if (own.has(id)) return []
        own.set(id, c.id)
        return [listedBefore.length > 0 ? { ...c, id, formerIds: [...(c.formerIds ?? []), ...listedBefore] } : { ...c, id }]
      })
    const models = named(reported.models, names.model)
    // A worker's local runtime is local to the worker, not to the project that owns these files.
    const declared = this.#declared.find((d) => d.id === backend)
    if (!reported.local || reported.cloud || this.#proxies.has(backend) || declared?.machine !== undefined || declared?.billed) {
      for (const m of models)
        if (m.creative?.studio) {
          const { studio: _, ...other } = m.creative
          m.creative = other
        }
    }
    this.#catalogs.set(backend, {
      ...reported,
      models,
      loras: named(reported.loras, names.lora),
      vaes: named(reported.vaes, names.vae),
      controls: named(reported.controls, names.control),
    })
    this.#names.set(backend, names)
  }

  /** `request` with its model, LoRAs, VAE and ControlNet as `backend` names them. */
  #inOwnIds(backend: string, request: GenerateRequest): GenerateRequest {
    const names = this.#names.get(backend)
    if (!names) return request
    const own = (kind: ChoiceKind, id: string) => names[kind].own.get(this.#now(kind, id)) ?? id
    const { control } = request
    return {
      ...request,
      model: own('model', request.model),
      // '' is the model's own VAE, which no backend lists.
      vae: request.vae && own('vae', request.vae),
      loras: request.loras.map((l) => ({ ...l, id: own('lora', l.id) })),
      ...(control ? { control: { ...control, adapter: own('control', control.adapter) } } : {}),
    }
  }

  /** `request` as `backend` gets it: with its own ids, and every picture upright. */
  async #handed(backend: string, request: GenerateRequest): Promise<GenerateRequest> {
    const files = new Map<string, string>()
    for (const file of inputsOf(request)) files.set(file, await this.#upright(file))
    return this.#inOwnIds(
      backend,
      mapInputs(request, (file) => files.get(file) ?? file),
    )
  }

  /**
   * The id recipes name a model, LoRA, VAE or ControlNet by now, for an id a recipe made before may name it by;
   * undefined while no listed backend has it. When several backends had a model under one id, it follows the backend
   * chosen for it, else the first.
   */
  current(kind: ChoiceKind, id: string): string | undefined {
    const names = this.#listed().flatMap((b) => this.#names.get(b)?.[kind] ?? [])
    if (names.some((n) => n.own.has(id))) return id
    if (kind === 'model' && this.#renamed.has(id)) return this.#renamed.get(id)
    return names.find((n) => n.current.has(id))?.current.get(id)
  }

  /** A paid choice must follow the same platform and its own model id, never a plugin's claim of a former id. */
  cloudIdentity(id: string, on?: string): string {
    const match = /^cloud:([^:]+):(.+)$/.exec(id)
    if (!match) return id
    const platform = match[1]!
    if ((on !== undefined && on !== platform) || !this.#catalogs.get(platform)?.cloud) return id
    const names = this.#names.get(platform)?.model
    const now = names?.current.get(id)
    if (!now?.startsWith('cloud:') || now === id || names?.own.get(now) !== match[2]) return id
    return this.#declared.some((d) => d.id === platform) ? now : id
  }

  /**
   * `recipe` named as recipes name its choices now. A run takes its recipe when it is queued, or before a
   * restart, so by the time it runs or keeps what it made, a file may have been hashed or an id brought up to date.
   */
  currentRecipe(recipe: Recipe): Recipe {
    return renamedRecipe(recipe, (kind, id) => this.current(kind, id))
  }

  /** `id`'s id now, or `id` itself while no listed backend has it. */
  #now(kind: ChoiceKind, id: string): string {
    return this.current(kind, id) ?? id
  }

  /** Where models run as each person chose them under ids they no longer go by: see `#rekeyPerson`. */
  #rekey(): void {
    for (const [account, person] of this.#people) this.#rekeyPerson(account, person)
  }

  /**
   * Where models run as `account` chose them under ids they no longer go by: each choice moves to the model's id now, and
   * is kept. A `pathFree` store's choice of a model whose id holds a path no backend knows is dropped, once every backend
   * has reported: one still starting may yet know it, or rename it.
   */
  #rekeyPerson(account: string, person: Person): void {
    const moved: Record<string, string> = {}
    const kept: Record<string, string> = {}
    let dropped = false
    const dropping = this.#runsOn.pathFree && !this.starting()
    for (const [id, backend] of Object.entries(person.choices)) {
      const now = this.#names.get(backend)?.model.current.get(id) ?? id
      if (now === id && dropping && pathIn(id) && this.current('model', id) === undefined) dropped = true
      else if (now === id) kept[id] = backend
      else {
        moved[now] = backend
        this.#renamed.set(id, now)
      }
    }
    if (!Object.keys(moved).length && !dropped) return
    // A choice already made under the new id stands.
    person.choices = { ...moved, ...kept }
    this.#keep(account, person)
  }

  /**
   * A backend's library changed; `null` when it is gone. Every backend's shows in the 引擎与平台 place, what the system or
   * a site said of a download without the paths and addresses in it (`shownSaid`).
   */
  library(backend: string, state: LibraryState | null): void {
    if (state) {
      const items = state.items.map((i) => (i.detail === undefined ? i : { ...i, detail: this.#shown(i.detail) }))
      this.#libraries.set(backend, { ...state, items })
    } else this.#libraries.delete(backend)
    this.#autoUpdate(backend)
    this.#emit()
  }

  /** The user changed how `backend` takes newer engine builds; an `auto` one takes what is listed now at once. */
  updatePolicyChanged(backend: string): void {
    this.#autoUpdate(backend)
    this.#emit()
  }

  /**
   * Under `auto`, starts the update of the engine build in use once its backend lists a newer one. Only the one in use:
   * the builds kept to go back to are there as they were. Each is started once a session, so an update the user
   * cancelled or that failed is not started over and over.
   */
  #autoUpdate(backend: string): void {
    const library = this.#libraries.get(backend)
    if (!library || this.#updates(backend) !== 'auto') return
    for (const item of library.items) {
      const key = `${backend}\n${item.id}`
      if (item.kind !== 'engine' || !item.active || item.state !== 'update' || this.#autoUpdated.has(key)) continue
      this.#autoUpdated.add(key)
      this.#calls.libraryCall(backend, 'download', [item.id]).catch((error: unknown) => {
        console.warn(`[backends] could not update ${item.id} of ${backend}: ${error instanceof Error ? error.message : String(error)}`)
      })
    }
  }

  /** `backend`'s library as the page sees it: a `pinned` engine shows no newer build, only the one it has. */
  #shownLibrary(backend: string): BackendSummary['library'] {
    const library = this.#libraries.get(backend)
    if (!library) return
    const pinned = this.#updates(backend) === 'pinned'
    if (!pinned && !library.items.some((i) => i.kind === 'model' && (i.repo || i.family))) return library
    return {
      ...library,
      items: library.items.map((item: OfferedItem) => {
        if (item.kind === 'model' && (item.repo || item.family)) {
          // A cached worker library can still carry the languages of a family that is no longer enabled here.
          const { promptLanguages: _, ...offer } = item
          const { promptLanguages } = this.#facts(offer)
          return promptLanguages ? { ...offer, promptLanguages } : offer
        }
        if (!pinned || item.kind !== 'engine' || item.state !== 'update') return item
        // A pinned version must not offer to activate a newer build whose download failed.
        const { problem: _problem, detail: _detail, size: _download, ...current } = item
        return { ...current, state: 'installed' as const }
      }),
    }
  }

  /** Keep the active recommendations separate from the catalogs so disabling a plugin withdraws them immediately. */
  modelFamilies(families: readonly (Pick<ModelFamily, 'id'> & FamilyFacts)[], sheets: readonly Contribution<'modelSheets'>[] = []): void {
    this.#families = new Map(families.map((f) => [f.id, f]))
    this.#sheets = sheets
    this.#emit()
  }

  /** Choose one sheet at each level. A missing setting can fall through to the family, never to a competing sheet. */
  #facts(model: Pick<BackendModel, 'repo' | 'identity' | 'family' | 'promptLanguages'>, entry?: LibraryEntry, file?: FileFacts) {
    const { identity } = model
    const source = file ?? model
    const repo = modelRepo(entry) ?? source.repo
    const family = entry?.architecture ?? source.family
    const exact = repo || identity ? modelSheet(this.#sheets, { ...(repo && { repo }), ...(identity && { identity }) })?.data : undefined
    const series = family ? modelSheet(this.#sheets, { family })?.data : undefined
    const fallback = family ? this.#families.get(family) : undefined
    const promptLanguages = Array.isArray(source.promptLanguages)
      ? source.promptLanguages
      : (exact?.promptLanguages ?? series?.promptLanguages ?? fallback?.promptLanguages)
    return { family, repo, exact, series, fallback, ...(promptLanguages && { promptLanguages }) }
  }

  /** The app's model library changed. */
  libraryModels(models: LibraryEntry[]): void {
    this.#files = models
    // A file found, hashed or gone changes what its models are named by.
    for (const backend of this.#reportedCatalogs.keys()) this.#unify(backend)
    this.#rekey()
    this.#emit()
  }

  /** Every backend's library, by backend id. */
  libraries(): [string, LibraryState][] {
    return [...this.#libraries]
  }

  /**
   * The models `job` runs with, as the backend that owns its model names them: the files on this machine of its model,
   * its LoRAs and its VAE, and, of a platform, its model's id in the 模型库.
   */
  uses(job: Job): { files: string[]; ids: string[] } {
    const r = this.currentRecipe(job.recipe)
    const backend = this.#placeOf(r.model, job.account)
    const catalog = backend === undefined ? undefined : this.#catalogs.get(backend)
    if (backend === undefined || !catalog) return { files: [], ids: [] }
    const model = catalog.models.find((c) => c.id === r.model)
    const choices = [model, ...r.loras.map((l) => catalog.loras.find((c) => c.id === l.id)), catalog.vaes.find((c) => c.id === r.vae)]
    return {
      files: choices.flatMap((c) => (c?.file === undefined ? [] : [c.file])),
      ids: catalog.cloud && model && model.file === undefined ? [model.id] : [],
    }
  }

  /** Engine builds cannot be reimported by opening a card with a workflow file. */
  isEngineBuild(backend: string, item: string): boolean {
    return this.#libraries.get(backend)?.items.some((i) => i.id === item && i.kind === 'engine') ?? false
  }
  /** Acts on `backend`'s library. */
  libraryCall(method: LibraryMethod, args: unknown[], backend: string): Promise<void> {
    if (!this.#libraries.has(backend)) throw new Error('这个运行位置没有可管理的引擎和模型')
    return this.#calls.libraryCall(backend, method, args)
  }

  /**
   * Tells the backends again as each person sees them, after what that depends on changed outside: a plugin credential
   * the user saved, or the files the open project carries (`carriedIn`).
   */
  refresh(): void {
    this.#emit()
  }

  /** A backend's catalog, or an empty one saying why there is none. */
  #catalogOf(backend: string): BackendCatalog {
    const kept = this.#catalogs.get(backend)
    if (kept) return kept
    if (this.#plugins && !this.#declared.some((d) => d.id === backend)) return nothing(`找不到运行位置「${backend}」：在「运行于」中换一个`)
    // One that reported, and has nothing now, is not on its way: its plugin stopped for good.
    return nothing(this.#reported.has(backend) ? '引擎没有启动' : STARTING)
  }

  /**
   * The plugins are still being found or a backend has not said yet which models it runs: it has not reported, or has
   * told only what it is busy with, listing none, as while it starts its engine. Which models can run is not known: the
   * one the person's default model runs on may be the slowest to start, and an id none knows yet may be one it offers.
   * One busy that lists models has said which it runs; it is not ready, as its blockers say.
   */
  starting(): boolean {
    return !this.#plugins || this.#silent().length > 0
  }

  /** Whether backend `backend` has said which models it runs (`starting`). */
  #told(backend: string): boolean {
    const c = this.#catalogs.get(backend)
    return this.#reported.has(backend) && !(c && !c.ready && !c.problem && c.busy !== undefined && c.models.length === 0)
  }

  /** The backends that have not said yet which models they run. */
  #silent(): DeclaredBackend[] {
    return this.#declared.filter((d) => !this.#told(d.id))
  }

  /**
   * An engine that has not said which models it runs, by name, so one of them may do the task of `call` for free;
   * undefined once all have. A platform costs, so it is none to wait for; nor is a machine billed by the time, which
   * takes a task only where the person chose it for the picture's model or the check of the run `call` is of named it.
   */
  #untold({ task, recipe, account, named }: TaskCall): string | undefined {
    if (!this.#plugins) return '插件'
    const { choices } = this.#person(account)
    const model = this.#now('model', recipe.model)
    const sent = [Object.hasOwn(choices, model) ? choices[model] : undefined, named?.[task]?.backend]
    return this.#silent().find((d) => (!d.billed || sent.includes(d.id)) && !this.#catalogs.get(d.id)?.cloud)?.name
  }

  /**
   * The backend that runs `call`'s model: the one it names, else the one the model runs on for its account, else the
   * platform the model's id names (`modelRef`). None while neither tells, as for the hash of a file any engine may have.
   */
  #ownerOf({ model, on, account }: Pick<TaskCall, 'model' | 'on' | 'account'>): string | undefined {
    return model ? (on ?? this.#placeOf(model, account) ?? /^cloud:([^:]+):/.exec(model)?.[1]) : undefined
  }

  /**
   * The backends still starting (`starting`) that `call` may go to: the one that runs its model (`#ownerOf`), else any. So
   * one turned off is not waited for, nor is another that starts meanwhile named in place of saying so.
   */
  #awaited(call: Pick<TaskCall, 'model' | 'on' | 'account'>): DeclaredBackend[] {
    const owner = this.#ownerOf(call)
    return this.#silent().filter((d) => owner === undefined || d.id === owner)
  }

  /** Whether `call` may still find what runs it: a backend it may go to is starting, or the plugins are not found yet. */
  #coming(call: Pick<TaskCall, 'model' | 'on' | 'account'>): boolean {
    return !this.#plugins || this.#awaited(call).length > 0
  }

  /**
   * The backends whose models are listed: every one with a catalog, ready or not, in the order the plugins declare them,
   * so a model whose engine is not ready still shows, with what it needs, and none of them comes first by default.
   */
  #listed(): string[] {
    return this.#declared.filter((d) => this.#catalogs.has(d.id)).map((d) => d.id)
  }

  /** The listed backends that offer `model`: the places it can be run, as a page offers them. */
  #offering(model: string): string[] {
    const now = this.#now('model', model)
    return this.#listed().filter((id) => this.#catalogs.get(id)?.models.some((m) => m.id === now))
  }

  /** Whether `backend` lists `model`, by its id now, as one it cannot run (`ModelChoice.unfit`). */
  #unfitAt(backend: string, model: string): boolean {
    return this.#catalogs.get(backend)?.models.find((m) => m.id === model)?.unfit !== undefined
  }

  /** How `backend` can run `model`, by its id now, as a page reads it too; see runsAt. */
  #runsAt(backend: string, model: string): ReturnType<typeof runsAt> {
    const [d, c] = [this.#declared.find((d) => d.id === backend), this.#catalogs.get(backend)]
    const m = c?.models.find((m) => m.id === model)
    if (!d || !c || !m) return 'nowhere'
    return runsAt(
      {
        ready: c.ready,
        ...(!c.problem && c.busy ? { busy: c.busy } : {}),
        ...(this.#local(d, c) ? { local: true as const } : {}),
        cloud: !!c.cloud,
        ...(d.billed ? { billed: true as const } : {}),
      },
      m,
    )
  }

  /**
   * The backend `model` runs on for `account`, under any id a recipe may name it by; see resolvePlace. Not settled on one
   * that cannot run it while another it may go to by itself has not said yet which models it runs: that one may run it.
   * Without `byNow`, which of several can run it at the moment tells nothing.
   */
  #placeOf(model: string, account: string | undefined, byNow = true): string | undefined {
    const now = this.#now('model', model)
    const { choices } = this.#person(account)
    const chosen = Object.hasOwn(choices, now) ? choices[now] : undefined
    const place = resolvePlace(
      this.#offering(now),
      chosen,
      (id) => this.#billed(id),
      (id) =>
        !!this.#credentialsOf(
          this.#declared.find((d) => d.id === id),
          account,
        ).missing || this.#unfitAt(id, now),
      (id) => (byNow ? this.#runsAt(id, now) : 'elsewhere'),
    )
    const early = chosen === undefined && place !== undefined && this.#unfitAt(place, now) && this.#silent().some((d) => !d.billed)
    return early ? undefined : place
  }

  /** Model `id` as the backend it runs on for `account` lists it; undefined while none does. */
  modelOf(id: string, account: string | undefined): ModelChoice | undefined {
    const [place, now] = [this.#placeOf(id, account), this.#now('model', id)]
    return place === undefined ? undefined : this.#catalogs.get(place)?.models.find((m) => m.id === now)
  }

  /**
   * Where `job` goes, the backend its model runs on for its account, with the prices listed there: the same model may be
   * free on another backend, which must not let a run skip the spend gate that is then charged. Undefined while that
   * backend does not offer it.
   */
  listed({ recipe, account }: Job): Listed | undefined {
    const place = this.#placeOf(recipe.model, account)
    return place === undefined ? undefined : this.#listedAt(place, this.#now('model', recipe.model))
  }

  /** Whether `backend` runs `model`, as a request names it, on the processor alone (`ModelChoice.processorOnly`). */
  processorOnly(backend: string, model: string): boolean {
    const id = this.#now('model', model)
    return this.#catalogs.get(backend)?.models.find((m) => m.id === id)?.processorOnly === true
  }

  #listedAt(on: string, model: string): Listed | undefined {
    const offered = this.#catalogs.get(on)?.models.find((m) => m.id === model)
    return offered && { on, model, prices: offered.prices ?? [] }
  }

  /** A service without a price or a worker's local runtime is not necessarily running on this computer. */
  #local(d: DeclaredBackend, c: BackendCatalog | undefined): boolean {
    return d.machine === undefined && !d.billed && !c?.cloud && !!c?.local
  }

  #performance(d: DeclaredBackend, c: BackendCatalog | undefined): Pick<BackendSummary, 'local' | 'build' | 'history' | 'variants'> {
    if (d.machine !== undefined || d.billed || c?.cloud) return {}
    const variants = d.variants ? { variants: d.variants } : {}
    if (!c || !this.#local(d, c)) return variants
    const active = this.#libraries.get(d.id)?.items.find((i) => i.kind === 'engine' && i.active)
    const build = [d.version, c.engine?.version, active?.id, c.profile].filter(Boolean).join(' · ')
    const history = this.#history?.list(d.id)
    return { ...variants, local: true as const, build, ...(history?.length ? { history } : {}) }
  }

  #timing({ backend, catalog }: Pick<Ready, 'backend' | 'catalog'>, model: ModelChoice | undefined, job: Job) {
    if (!this.#history || !catalog.local || !model || model.processorOnly || pathIn(model.id) || pathIn(model.name)) return
    const d = this.#declared.find((d) => d.id === backend)
    if (!d) return
    const runtime = this.#performance(d, catalog)
    if (!runtime.build) return
    const work = workload(job.recipe, job.inputs)
    const history = this.#history
    const { build } = runtime
    return {
      seconds: measured({ ...runtime, ...(catalog.engine ? { engine: catalog.engine } : {}) }, model, history.devices(), work).seconds,
      start: () => history.begin(backend, d.plugin, model, build, work),
    }
  }

  /**
   * The backends and their models as `account` sees them: where they chose models to run, their keys and key checks.
   * Someone who `runsMachine` is offered the models people brought as anyone is, and still has every one in the
   * backends' library rows and counts, to manage (`BackendSummary.unoffered`).
   */
  info(account: string | undefined, runsMachine = false): BackendInfo {
    const person = this.#person(account)
    const who = account ?? this.#unnamed
    // A model people brought in a file of theirs, as a server's worker lists a dropped workflow, is theirs, its name and
    // the values marked in it: offered to them, and in a project that carries its file to everyone in it.
    let carried: ReadonlySet<string> | undefined
    const hidden = new Set<string>()
    const offered = (backend: string, m: ModelChoice) => {
      const by = carriersOf(m)
      if (by === undefined || (who !== undefined && by.includes(who)) || (carried ??= this.#carried()).has(m.id)) return true
      hidden.add(`${backend}\0${m.id}`)
      return false
    }
    const files = !this.#naming && this.#files.length ? new Map<string, FileFacts>() : undefined
    const first = new Map<string, number>()
    let index = 0
    const models = this.#listed().flatMap((id) => {
      const c = this.#catalogOf(id)
      const remote = this.#proxies.has(id)
      const live = remote && !this.#declared.find((d) => d.id === id)?.machineOffline
      return c.models
        .filter((m) => offered(id, m))
        .map((source: ModelChoice & Pick<BackendModel, 'repo' | 'carriedBy'>) => {
          const worker = remote ? workerModel(source) : undefined
          const m: typeof source = worker?.model ?? source
          const entry = entryOf(m, this.#files)
          const sha256 = entry?.sha256
          // Local engines are declared before proxies. Share only a visible file's facts, never a name match or a workflow.
          let file: FileFacts | undefined
          if (files && sha256 && (m.file || m.sha256 === sha256) && !c.cloud && !m.carriedBy && !m.fixed && !m.opensInEngine) {
            file = files.get(sha256)
            if (!file) {
              file = { starts: [] }
              // Local card first (below), then the cards of matching copies, before any engine's file configuration.
              if (entry?.machines)
                for (const copy of Object.values(entry.machines))
                  if (copy.present && copy.settings && copy.settings !== entry.card.settings) file.starts.push(copy.settings)
              files.set(sha256, file)
            }
            if (m.repo) file.repo ??= m.repo
            if (m.family) file.family ??= m.family
            if (Array.isArray(m.promptLanguages)) file.promptLanguages ??= m.promptLanguages
            if (m.samplingDefaults) file.starts.push(m.samplingDefaults)
          }
          const i = index++
          const at = first.get(m.id) ?? i
          if (at === i) first.set(m.id, i)
          return {
            m,
            id,
            c,
            entry,
            file,
            merged: live ? worker?.merged : undefined,
            i,
            at,
            elsewhere: this.#placeOf(m.id, account) === id ? 0 : 1,
          }
        })
    })
    // Keep models in listing order, each with the chosen engine first. Resolve defaults only once all copies have been seen.
    const ordered = models
      .sort((a, b) => a.at - b.at || a.elsewhere - b.elsewhere || Number(!!a.m.unfit) - Number(!!b.m.unfit) || a.i - b.i)
      .map(({ m, id, c, entry, file, merged }) => {
        const { family, repo, exact, series, fallback, promptLanguages } = this.#facts(m, entry, file)
        const offer = m.creative?.studio && this.#names.get(id)?.model.own.get(m.id)
        // A worker sends the library cards separately. Only the project merges them with the file's own configuration.
        const start = this.#naming
          ? m
          : withSampling(m, c, [
              entry?.card.settings,
              ...(file?.starts ?? [m.samplingDefaults]),
              exact?.samplingDefaults,
              // A live worker can report a distilled folder's actual settings even when it cannot label their origin.
              merged,
              series?.samplingDefaults,
              fallback?.samplingDefaults,
            ])
        return {
          ...start,
          ...(promptLanguages && { promptLanguages }),
          ...(repo && { repo }),
          capabilities: capabilitiesOf(c, m.id),
          backend: id,
          ...(offer && this.#libraries.get(id)?.items.some((item) => item.kind === 'model' && item.id === offer) && { offer }),
          ...(entry?.sha256 && { sha256: entry.sha256 }),
          ...(family && { family }),
        }
      })
    return {
      models: ordered,
      runsOn: { ...person.choices },
      backends: this.#declared.map((d) => {
        const c = this.#catalogs.get(d.id)
        const { vaes, loras, samplers, schedulers, controls, problem } = this.#catalogOf(d.id)
        const { missing, values } = this.#credentialsOf(d, account)
        const library = this.#shownLibrary(d.id)
        // A model not offered is not counted, nor listed among the library's rows, which go by the models' ids, unless
        // the person runs the machine, whose 模型库 manages them all.
        const unlisted = (id: string) => !runsMachine && hidden.has(`${d.id}\0${id}`)
        const shown = library && { ...library, items: library.items.filter((i) => !unlisted(i.id)) }
        const unoffered = runsMachine ? [...hidden].flatMap((k) => (k.startsWith(`${d.id}\0`) ? [k.slice(d.id.length + 1)] : [])) : []
        const update = this.#updates(d.id)
        const checked = person.keyChecks.get(d.id)
        const key = checked && checked.of === fingerprint(values) ? checked.check : undefined
        if (
          c?.cloud &&
          c.ready &&
          d.machine === undefined &&
          !missing &&
          Object.keys(values).length > 0 &&
          checked?.of !== fingerprint(values)
        )
          this.#askOnce(d.id, account, person, values)
        // After the ask above, so the summary that started a check already says so.
        const checking = who !== undefined && this.#checking.has(checkingKey(who, d.id, fingerprint(values)))
        return {
          id: d.id,
          name: d.name,
          plugin: d.plugin,
          ready: c?.ready ?? false,
          ...this.#performance(d, c),
          ...(c?.cloud ? { cloud: true } : {}),
          ...(d.machine === undefined ? {} : { machine: d.machine }),
          ...(d.machineOffline ? { machineOffline: true as const } : {}),
          ...(d.unindexed && { unindexed: d.unindexed }),
          ...(d.ownName === undefined ? {} : { ownName: d.ownName }),
          ...(d.billed ? { billed: true as const } : {}),
          ...(!c?.ready && problem ? { problem } : {}),
          ...(!c?.ready && c?.noModels ? { noModels: true as const } : {}),
          ...(!c?.ready && !problem && c?.busy ? { busy: c.busy } : {}),
          ...(!this.#reported.has(d.id) ? { starting: true as const } : {}),
          ...(c?.engine ? { engine: c.engine } : {}),
          ...(this.#edits.has(d.id) ? { edits: true as const } : {}),
          // A platform runs nothing without a key it takes, whatever its catalog lists.
          ...(c && !missing && key?.state !== 'invalid' ? { modelCount: c.models.filter((m) => !unlisted(m.id)).length } : {}),
          ...(shown ? { library: shown } : {}),
          ...(unoffered.length ? { unoffered } : {}),
          ...(update !== 'notify' ? { update } : {}),
          ...(missing ? { missing } : {}),
          ...(key ? { key } : {}),
          ...(checking ? { checking: true as const } : {}),
          offers: { vaes, loras, samplers, schedulers, controls },
        }
      }),
      ...(this.starting() ? { starting: true as const } : {}),
    }
  }

  /**
   * What `job` is run by: the backend its model runs on, its plugin and engine, and the files of the backend's catalog
   * its recipe uses, hashed when the library has them; `sentTo` when it was sent there before, and the model may run
   * elsewhere now. Undefined when that backend is not known or gone.
   */
  provenance(job: Job, sentTo?: string): Omit<Provenance, 'app'> | undefined {
    const r = this.currentRecipe(job.recipe)
    const backend = sentTo ?? this.#placeOf(r.model, job.account)
    const declared = this.#declared.find((d) => d.id === backend)
    const catalog = backend === undefined ? undefined : this.#catalogs.get(backend)
    if (!declared || !catalog) return undefined
    const used = (kind: Provenance['models'][number]['kind'], choices: Choice[], id: string): Provenance['models'] => {
      const choice = choices.find((c) => c.id === id)
      if (!choice) return []
      const sha256 = entryOf(choice, this.#files)?.sha256
      return [{ kind, id, name: choice.name, ...(sha256 ? { sha256 } : {}) }]
    }
    // The adapter a request gets, as requestFor picks it: only a run with a layout input uses one.
    const adapter = job.inputs.some((i) => i.role === 'control')
      ? r.control.adapter || controlFor(catalog, r.model, catalog.controls, undefined, r.control.kind)?.id
      : undefined
    return {
      backend: { id: declared.id, plugin: declared.plugin, version: declared.version },
      ...(catalog.engine ? { engine: { name: catalog.engine.name, version: catalog.engine.version } } : {}),
      models: [
        ...used('model', catalog.models, r.model),
        ...r.loras.flatMap((l) => used('lora', catalog.loras, l.id)),
        ...used('vae', catalog.vaes, r.vae),
        ...(adapter === undefined ? [] : used('control', catalog.controls, adapter)),
      ],
    }
  }

  /**
   * What `job`'s first picture would be sent as, who would run it and with which files, and the backend's own form of
   * the request when it has one; see PipelineInfo. Paths are cut to file names and the plugin's credentials masked, as
   * the page that shows it to be copied may be on another machine.
   */
  async pipeline(
    job: Job,
    assetPath: (asset: string) => string | null,
  ): Promise<Pick<PipelineInfo, 'request' | 'backend' | 'models' | 'description'>> {
    const owner = this.#placeOf(job.recipe.model, job.account)
    const declared = this.#declared.find((d) => d.id === owner)
    // A model that runs nowhere yet still shows what it would send, with no control adapter of anyone's.
    const catalog = owner === undefined ? { controls: [] } : this.#catalogOf(owner)
    const asked = requestFor(job, 0, catalog, assetPath, join(this.#requests.root, 'run'))
    const request = owner === undefined ? asked : this.#inOwnIds(owner, asked)
    const made = this.provenance(job)
    const description =
      !job.recipe.speech && owner !== undefined && this.#reachable(owner) ? await this.#calls.describe(owner, request) : null
    const secrets = Object.values(this.#credentialsOf(declared, job.account).values)
    // Named as the request it shows names them, the backend's own ids, so the page finds each file the request uses.
    const names = owner === undefined ? undefined : this.#names.get(owner)
    const info: Pick<PipelineInfo, 'request' | 'backend' | 'models' | 'description'> = {
      request,
      ...(made && declared ? { backend: { ...made.backend, name: declared.name, ...(made.engine ? { engine: made.engine } : {}) } } : {}),
      models: (made?.models ?? []).map((m) => ({
        ...m,
        id: names?.[m.kind].own.get(m.id) ?? m.id,
        ...(m.sha256 ? { autov2: autoV2(m.sha256) } : {}),
      })),
      ...(description ? { description } : {}),
    }
    // A model's id can hold a path too, such as an imported ComfyUI workflow's.
    return redacted(info, secrets, new Set([request.prompt, request.negative])) as typeof info
  }

  /**
   * `backend`'s own form of what it ran for `job`'s first picture with `seed`, for an exported picture to carry; null
   * when the backend describes no requests or is no longer there. As for `pipeline`, paths are cut to file names and the
   * plugin's credentials masked: the file leaves the machine.
   */
  async described(
    job: Job,
    seed: number | undefined,
    backend: string,
    assetPath: (asset: string) => string | null,
  ): Promise<RequestDescription | null> {
    const declared = this.#declared.find((d) => d.id === backend)
    if (!declared || !this.#reachable(backend) || job.recipe.speech) return null
    const asked = requestFor(job, 0, this.#catalogOf(backend), assetPath, join(this.#requests.root, 'run'))
    // The seed the result was made with, where the recipe may leave it to each run.
    const request = seed === undefined ? asked : { ...asked, seed }
    const description = await this.#calls.describe(backend, request)
    const secrets = Object.values(this.#credentialsOf(declared, job.account).values)
    return description && (redacted(description, secrets, new Set([request.prompt, request.negative])) as RequestDescription)
  }

  /**
   * Asks `backend`'s platform whether it takes the key `account` saved for its plugin, through the balance call or,
   * where the platform does not tell the balance, its key check, both of which spend nothing; what it found shows with the backend on their pages until their credentials change. Only the
   * platform refusing the key makes it invalid: no connection, too many requests or an empty account say nothing of the
   * key, so they leave a refusal of the same key standing on those pages; the caller still hears what this check found,
   * naming the platform not reached, so a person who asked again learns it was not. The key is masked out of the reason, as a
   * platform's answer can echo it and the reason is shown. Asked again about the same key while a check of it is under
   * way, as a page that saved it and the kernel's own first ask do at once, it answers with that check.
   */
  async checkKey(backend: string, account: string): Promise<KeyCheck> {
    const declared = this.#declared.find((d) => d.id === backend)
    if (!declared || !this.#reachable(backend)) throw new Error(`找不到运行位置「${backend}」：在「运行于」中重选`)
    const { values, missing } = this.#credentialsOf(declared, account)
    if (missing) throw new Error(`先填写${missing}`)
    const of = fingerprint(values)
    const key = checkingKey(account, backend, of)
    const running = this.#checking.get(key)
    if (running) return running
    // Told once the check is no longer under way, so the pages that showed it under way see what it found.
    const check = this.#checkKey(backend, account, values, of).finally(() => {
      this.#checking.delete(key)
      this.#emit()
    })
    this.#checking.set(key, check)
    return check
  }

  /** Asks platform `to` where the job it has as `state` stands, with `account`'s keys; `unknown` when it cannot be asked. */
  async query({ backend, plugin }: Platform, state: JobState, account: string): Promise<JobStatus> {
    if (!this.holds({ backend, plugin })) return 'unknown'
    const { missing, values } = this.#credentialsOf(
      this.#declared.find((d) => d.id === backend),
      account,
    )
    if (missing || !this.#plugins?.query) return 'unknown'
    return this.#plugins.query(backend, state, values)
  }

  /**
   * The platform `model` runs at for `account`; null when it runs on a machine, and undefined when neither is known, as
   * while its plugin is off.
   */
  platformOf(model: string, account: string | undefined): Platform | null | undefined {
    const backend = this.#placeOf(this.#now('model', model), account)
    const catalog = backend === undefined ? undefined : this.#catalogs.get(backend)
    const declared = this.#declared.find((d) => d.id === backend)
    if (!catalog || !declared) return undefined
    return catalog.cloud ? platform(declared, catalog) : null
  }

  /** Whether the plugin that sent a request to platform `to` runs, so what became of the request can be asked and fetched. */
  holds({ backend, plugin }: Pick<Platform, 'backend' | 'plugin'>): boolean {
    const declared = this.#declared.some((d) => d.id === backend && d.plugin === plugin && d.machine === undefined)
    const catalog = this.#catalogs.get(backend)
    return declared && !!catalog?.ready && !!catalog.cloud
  }

  async #checkKey(backend: string, account: string, values: Credentials, of: string): Promise<KeyCheck> {
    let check: KeyCheck
    try {
      const balance = await this.#calls.balance(backend, values)
      if (balance) check = { state: 'valid', balance }
      else check = (await this.#calls.checkKey?.(backend, values)) ? { state: 'valid' } : { state: 'unknown' }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const reason = masked(message, Object.values(values))
      const name = this.#declared.find((d) => d.id === backend)?.name
      check = refusedKey(message)
        ? { state: 'invalid', reason }
        : unreachable(message)
          ? // Which platform was not reached, as the ways to start and 引擎与平台 list several.
            { state: 'unknown', reason: name ? reason.replace('平台', `「${name}」`) : reason, offline: true }
          : { state: 'unknown', reason }
    }
    const before = this.#person(account).keyChecks.get(backend)
    if (check.state !== 'unknown' || before?.of !== of || before.check.state !== 'invalid') {
      this.#person(account).keyChecks.set(backend, { of, check })
    }
    return check
  }

  /**
   * Asks `backend`'s platform about the key `account` saved, once each time it becomes the saved key, when no check of it
   * is held: a check lives only as long as the kernel, and a key the platform refuses must not count as one it takes
   * after a restart, or after it is put back, until someone asks. One that names no account is no one's, and is not asked about.
   */
  #askOnce(backend: string, account: string | undefined, person: Person, values: Credentials): void {
    const who = account ?? this.#unnamed
    const of = fingerprint(values)
    if (who === undefined || person.asked.get(backend) === of) return
    person.asked.set(backend, of)
    this.checkKey(backend, who).catch((error: unknown) =>
      console.warn(`[backends] could not ask ${backend} about its key: ${String(error)}`),
    )
  }

  /** A runner that reads input pictures from a project's assets. */
  runner(assetPath: (asset: string) => string | null): Runner {
    return {
      generate: (job, hooks) => this.#generate(job, assetPath, hooks),
      cancelMachine: (backend, state) => this.#proxies.get(backend)?.cancelMachine?.(state),
    }
  }

  /**
   * `spec` drawn again by `recipe`'s model, or the `model` chosen for it, for `account` (`Call.account`), within the
   * limits its catalog declares; see redraw.ts. With what its run's checks `named` (`TaskCall.named`).
   */
  async redraw(
    asked: Recipe,
    account: Account | undefined,
    going: Going,
    spec: RedrawSpec,
    codec: Codec,
    signal: AbortSignal,
    progress: (progress: RunProgress) => void,
    pay?: Paying,
  ): Promise<Redrawn[]> {
    const { model, named } = going
    // Both the limits and the prompt languages are known once the chosen backend has started.
    await this.#started(signal, model ? { model, refs: asked.refs } : asked, account?.id)
    const recipe = this.#redrawRecipe(asked, model, account?.id)
    const goes = this.#redrawCall(asked, account?.id, going, spec.input, spec.mask !== null)
    if (goes && shownFor(goes.chosen.model, goes.call.task)) {
      if (going.lacks) throw new RunFailure(going.lacks)
      const call = { ...goes.call, model: goes.chosen.model.id, ...(account ? { accountName: account.name } : {}) }
      return this.#instructed(call, spec, codec, signal, progress, pay)
    }
    const refused =
      named &&
      goes &&
      (await this.#notAgreed(goes.call, goes.chosen, async () =>
        times(await this.checkRedraw(asked, account?.id, spec.input, spec.mask, spec.mask !== null, { model }), spec.count),
      ))
    if (refused) throw refused
    // The redraw keeps a requested seed across tiles and on the result, even when the backend reports none.
    const seeded = goes?.chosen.model.takes?.includes('seed') ?? true
    const engine: Engine = (init, mask, o, report) => this.#draw(recipe, account, codec, init, mask, o, seeded, signal, report, pay)
    return redraw(seeded ? spec : { ...spec, seed: null }, { codec, engine, limits: this.#limits(recipe.model, account?.id), progress })
  }

  /** A step can choose a model that reads the original words even when the card's model needs English. */
  #redrawRecipe(asked: Recipe, model: string | undefined, account: string | undefined): Recipe {
    if (!model) return asked
    if (asked.english?.length) {
      const id = this.#now('model', model)
      if (!readsNoChinese(this.info(account).models.find((m) => m.id === id))) {
        const { english: _, ...original } = asked
        return { ...original, model }
      }
    }
    return model === asked.model ? asked : { ...asked, model }
  }

  /** What `model` draws well and at most where it runs for `account`, as its catalog says. */
  #limits(model: string, account: string | undefined): EngineLimits {
    const place = this.#placeOf(model, account)
    const catalog = place === undefined ? undefined : this.#catalogs.get(place)
    const now = this.#now('model', model)
    return engineLimits(catalog?.models.find((m) => m.id === now)?.limits)
  }

  async check(job: Job, assetPath: (asset: string) => string | null): Promise<JobCheck> {
    const asked = { ...job, recipe: this.currentRecipe(job.recipe) }
    const unfit = this.#unfit(asked.recipe, asked.account)
    if (unfit) return { ok: false, reason: unfit }
    const on = this.#ready(asked.recipe, asked.account)
    this.#checkBound(job, asked, on)
    // Even a paused queue entry is priced on reopening. Its words and files stay here until explicit dispatch.
    const probe = !!(asked.bound || asked.recipe.speech) && (!on.catalog.local || on.catalog.cloud || this.#proxies.has(on.backend))
    return this.#checkOn(on, asked, assetPath, probe)
  }

  /** What backend `backend` says of `asked`, its recipe named as now. */
  async #checkOn(on: Ready, asked: Job, assetPath: (asset: string) => string | null, probe = false): Promise<JobCheck> {
    const { backend, catalog, credentials } = on
    const issue = this.#inputIssue(catalog, asked)
    if (issue) return { ok: false, reason: issue }
    const request = requestFor(asked, 0, catalog, probe ? () => 'input.png' : assetPath, join(this.#requests.root, 'check'))
    checkDesign(asked, request)
    if (probe) {
      request.prompt = asked.recipe.speech ? '字'.repeat(request.prompt.length) : '画面'
      request.negative = ''
      delete request.creation
      delete request.plugins
      delete request.params
    }
    // Only the source PNG exists at this point. It is replaced by the resized drawing before execution.
    if (asked.drawing) request.planning = true
    const answer = await this.#calls.check(backend, request, credentials, this.#verify(asked, on))
    const model = catalog.models.find((m) => m.id === asked.recipe.model)
    if (!answer.ok || !model) return answer
    const rate = rateOf(model)
    const seconds = this.#timing({ backend, catalog }, model, asked)?.seconds
    return { ...answer, ...(rate ? { rate } : {}), ...(seconds !== undefined ? { seconds } : {}) }
  }

  /**
   * An edit pass has not been rendered yet and a worker has no project files at check time. Some engines decode
   * even a dry run's inputs. Give those plans a white 16×16 grayscale PNG, keeping the requested size and roles.
   * The fixed PNG requires no native image library on a worker. Checks of actual local files still use them directly.
   */
  async #checkPlan({ calls, backend, credentials }: Ready, request: GenerateRequest): Promise<CheckResult> {
    if (request.kind !== 'image' || request.media?.length || !inputsOf(request).length) {
      return calls.check(backend, request, credentials)
    }
    const dir = await this.#folder(backend, 'check')
    try {
      const image = join(dir, 'input.png')
      await writeFile(
        image,
        'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAAAAAA6mKC9AAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAD0lEQVQY02P4jwYYRrYAAID5/wF9g5q5AAAAAElFTkSuQmCC',
        'base64',
      )
      const out = join(dir, 'out')
      await mkdir(out)
      return await calls.check(backend, { ...mapInputs(request, () => image), dir: out, planning: true }, credentials)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

  /**
   * Whether `redraw` would draw a picture of `size` again on `recipe`'s model or the `model` chosen for it, through
   * `mask` when it is given, what all the engine calls that takes would cost, tiles included, and who would run them
   * (`runs`). `mask` may be the box of what a mask not written yet redraws. `masked` with no mask is a redraw through a
   * mask not known at all, so all of the picture counts as its region. Checked for `account`, where they run the model,
   * with their keys; with `named` for a call of a run (`TaskCall.named`).
   */
  async checkRedraw(
    asked: Recipe,
    account: string | undefined,
    size: Size,
    mask: Bitmap | Box | null,
    masked = mask !== null,
    going: Going = {},
  ): Promise<CallCheck> {
    const recipe = this.#redrawRecipe(asked, going.model, account)
    const ready = this.#ready(recipe, account)
    const { backend, catalog } = ready
    const model = this.#now('model', recipe.model)
    const blocker = redrawBlocker(catalog, model, masked, going.extend)
    if (blocker) return { ok: false, reason: blocker }
    const bitmap = mask && 'data' in mask ? mask : null
    const issue = bitmap && maskIssue(size, bitmap)
    if (issue) return { ok: false, reason: issue }
    const goes = this.#redrawCall(asked, account, going, size, masked)
    if (goes && shownFor(goes.chosen.model, goes.call.task)) {
      return this.#withPlace(goes.call, goes.chosen, await this.#selectionCheck(goes.call, goes.chosen, size, mask))
    }
    const limits = this.#limits(recipe.model, account)
    const region = mask && !('data' in mask) ? mask : masked ? { x: 0, y: 0, ...size } : null
    const plan = bitmap ? redrawPasses(size, bitmap, limits) : redrawPlan(size, region, limits)
    if (typeof plan === 'string') return { ok: false, reason: plan }
    // Calls of one size cost the same, so each size is asked once: an upscale may draw hundreds of tiles.
    const sizes = new Map<string, { size: Size; calls: number }>()
    for (const pass of plan) {
      const key = `${pass.size.width}×${pass.size.height}`
      sizes.set(key, { size: pass.size, calls: (sizes.get(key)?.calls ?? 0) + 1 })
    }
    const ask = { prompt: recipe.prompt, strength: 1, seed: null }
    const results = await Promise.all(
      [...sizes.values()].map(async ({ size: s, calls: n }) => ({
        result: await this.#checkPlan(ready, editRequest(recipe, ask, s, masked, '')),
        n,
        pass: s,
      })),
    )
    const runs = this.#runs(backend, catalog.models.find((m) => m.id === model)?.name ?? model)
    const refused = results.find(({ result }) => !result.ok)
    if (refused) {
      const { reason } = refused.result
      return { ...refused.result, ...(reason === undefined ? {} : { reason: ofPass(reason, refused.pass, size) }), runs }
    }
    // One redraw's calls all go to one model, which charges in one currency.
    const [cost] = sumCosts(results.flatMap(({ result, n }) => (result.cost ? [{ ...result.cost, amount: result.cost.amount * n }] : [])))
    // Its passes run one after another, so it takes as long as all of them.
    const timed = results.flatMap(({ result, n }) => (result.seconds === undefined ? [] : [result.seconds * n]))
    const seconds = timed.length ? timed.reduce((a, b) => a + b, 0) : undefined
    const task = masked ? 'inpaint' : 'image-to-image'
    const all: CheckResult = { ok: true, ...(cost ? { cost } : {}), ...(seconds === undefined ? {} : { seconds }) }
    const checked: CallCheck = { ...all, runs, ...this.#priceKind(task, backend, model, all, plan.length) }
    return goes ? this.#withPlace(goes.call, goes.chosen, checked) : checked
  }

  /**
   * What is to know of the cost of engine task `task` on `model` at `backend`, `checked` for all its `requests`: that a
   * platform tells none, as one charges without it too, so it is no free call; or that it goes by the hour.
   */
  #priceKind(
    task: string,
    backend: string,
    model: string,
    checked: CheckResult,
    requests = 1,
  ): { unpriced?: Unpriced[]; hourly?: Hourly[] } {
    if (!checked.ok) return {}
    if (checked.cost) return byTheHour(this.#listedAt(backend, model), requests, checked.cost)
    if (!this.#catalogs.get(backend)?.cloud) return {}
    const { backend: platform } = this.#runs(backend, model)
    return { unpriced: Array.from({ length: requests }, () => ({ task, on: backend, model, platform })) }
  }

  /**
   * Making the pictures of `job`, estimated at no cost, when that is a platform's call, or one of an engine with a price
   * that told none, as while it is busy: nobody knows what it costs.
   */
  unpriced(job: Job): Unpriced | undefined {
    const place = this.#placeOf(job.recipe.model, job.account)
    if (place === undefined || !(this.#catalogs.get(place)?.cloud || this.listed(job)?.prices.length)) return undefined
    const model = this.#now('model', job.recipe.model)
    return { task: 'generate', on: place, model, platform: this.#runs(place, model).backend }
  }

  /** A redraw of a picture of `size` as the task it is, on the `model` chosen for it, or `recipe`'s; undefined where that is not offered. */
  #redrawCall(
    recipe: Recipe,
    account: string | undefined,
    { model: own, named, extend }: Going,
    { width, height }: Size,
    masked: boolean,
  ): { call: TaskCall; chosen: Chosen } | undefined {
    const on = own || recipe.model
    const ready = this.#ready({ ...recipe, model: on }, account)
    const model = ready.catalog.models.find((m) => m.id === this.#now('model', on))
    if (!model) return undefined
    const call: TaskCall = {
      task: masked ? 'inpaint' : 'image-to-image',
      recipe,
      width,
      height,
      ...(own ? { model: own } : {}),
      ...(named ? { named } : {}),
      ...(extend ? { extend } : {}),
      ...(account === undefined ? {} : { account }),
    }
    return { call, chosen: { ready, model } }
  }

  /** The name of the platform that backend `id` is; undefined for one that runs on the person's own machines. */
  platform(id: string): string | undefined {
    return this.#catalogs.get(id)?.cloud ? (this.#declared.find((d) => d.id === id)?.name ?? id) : undefined
  }

  /** Who runs a call: the model and its backend, by the names the user reads. */
  #runs(backend: string, model: string): ModelOnBackend {
    return { model, backend: this.#declared.find((d) => d.id === backend)?.name ?? backend }
  }

  /**
   * Whether a task would run, what it would cost, and who would run it (`runs`), with the model and the backend by their
   * ids when that is an engine of this machine (`here`), to ask for just that; a task no backend can do now is refused
   * with the reason, and how the engine here stands that `lacks` for it, as one does for a small tool nobody named a
   * platform for, where it is nothing the call asks.
   */
  checkTask({ media: _files, ...call }: TaskCall): Promise<CallCheck> {
    if (call.stepIndex !== undefined && call.inputPictures === undefined) {
      // A retry may know the count from the request it stopped, even when its old plugin cannot plan it.
      const count = this.#was(call)?.paid?.calls?.[call.stepIndex]?.inputPictures
      if (count !== undefined) call.inputPictures = count
    }
    return this.#checked(call, (chosen) =>
      shownFor(chosen.model, call.task) ? this.#instructCheck(call, chosen, call, null) : this.#taskCheck(call, chosen),
    )
  }

  /** What a check of `call` tells, `check` being what the place it goes to says. */
  async #checked(call: TaskCall, check: (chosen: Chosen) => Promise<CallCheck>): Promise<CallCheck> {
    const chosen = this.#choose(call)
    if (chosen instanceof Error) {
      const setUp = !call.model && !this.starting() && (SMALL_TOOLS.has(call.task) || this.#installable(call.task))
      return refusal(chosen, setUp ? (this.#engineProblem(call.task)?.lacks ?? 'uninstalled') : undefined)
    }
    if (!isChosen(chosen)) return { ok: true, waits: await this.#wait(call, chosen, check), shown: { [call.task]: null } }
    return this.#withPlace(call, chosen, await check(chosen))
  }

  /** `checked` of `call` at `chosen`, with where it goes, and for one of a run, how that stands to what the person was shown. */
  async #withPlace(call: TaskCall, chosen: Chosen, checked: CallCheck): Promise<CallCheck> {
    if (!checked.ok) return checked
    const answer: CallCheck = { ...checked, shown: await this.#placeOfCall(call, chosen, checked.cost) }
    if (!call.named || !this.#paid(chosen) || (await this.#asShown(call, chosen, async () => checked.cost))) return answer
    // A retry can have a confirmed price even when an old plan cannot name its inputs. Only defer this
    // check if the missing count explains the missing price. Dispatch still checks the actual files.
    const was = this.#was(call)
    if (!checked.cost && !call.prices && call.inputPictures === undefined && was?.paid?.cost && this.#sameAsShown(call, chosen)) {
      if (was.tier === tierOn(chosen.model, this.currentRecipe(call.recipe))) {
        const base = await this.#cost({ ...call, inputPictures: 0 }, chosen, was.card)
        if (base?.currency === was.paid.cost.currency && base.amount <= was.paid.cost.amount) return answer
      }
    }
    return { ...answer, dearer: this.#sinceShown(call, chosen, checked.cost) }
  }

  /** `chosen` for `call` with what it asks, as a check lists it among its step's places (`#taskKey`). */
  async #placeOfCall(call: TaskCall, chosen: Chosen, cost?: Cost): Promise<NamedPlaces> {
    const key = this.#taskKey(call)
    const { stepIndex, inputPictures } = call
    if (stepIndex !== undefined && this.#paid(chosen) && !rateOf(chosen.model)) {
      const place = this.#namedAt(this.currentRecipe(call.recipe), chosen)
      const quote = { ...(cost && { cost }), ...(inputPictures === undefined ? {} : { inputPictures }) }
      return { [key]: { ...place, paid: { calls: { [stepIndex]: quote } } } }
    }
    return { [key]: await this.#priced(call, chosen) }
  }

  /** What `call` is listed by among its step's places: its task, with the model chosen for it, as a step may ask for both. */
  #taskKey({ task, model }: TaskCall): string {
    return model ? `${task}:${this.#now('model', model)}` : task
  }

  /**
   * Where the check of the run `call` is of named it to go. A chosen model that was not listed is held to what the same
   * task was, as each call of an instruction edit is, which goes on the model taken for it.
   */
  #was(call: TaskCall): NamedPlace | undefined {
    return call.named?.[this.#taskKey(call)] ?? call.named?.[call.task]
  }

  /** That `call` waits for the engine `waitsFor`, and what it would cost where it could go at once, as `check` tells. */
  async #wait(call: TaskCall, { waitsFor }: Waiting, check: (chosen: Chosen) => Promise<CallCheck>): Promise<EngineWait> {
    const why = `正在等待${/^\w/.test(waitsFor) ? ` ${waitsFor} ` : waitsFor}启动`
    const other = this.#choose(call, true)
    // One that cannot be checked is not offered; the wait is for another.
    const checked = isChosen(other) ? await check(other).catch(() => undefined) : undefined
    return isChosen(other) && checked?.ok ? { why, instead: await this.#offer(call, other, checked.cost, this.#nameAt(other)) } : { why }
  }

  /** `call` at `chosen` for the person to press, where it costs `cost`; `to` names what they change to by it, if anything. */
  async #offer(call: TaskCall, chosen: Chosen, cost: Cost | undefined, to: string | undefined): Promise<Offer> {
    return { ...(to === undefined ? {} : { to }), ...(cost ? { cost } : {}), places: await this.#placeOfCall(call, chosen, cost) }
  }

  /** The backend `chosen` runs on, by the name the person reads. */
  #nameAt({ ready, model }: Chosen): string {
    return this.#runs(ready.backend, model.name).backend
  }

  async #taskCheck(call: TaskCall, { ready, model }: Chosen): Promise<CallCheck> {
    const request = taskRequest(this.#currentCall(call), ready.catalog, model, join(this.#requests.root, 'check'))
    const here = !ready.catalog.cloud && this.#declared.some((d) => d.id === ready.backend && ownMachine(d))
    const checked = await ready.calls.check(ready.backend, request, ready.credentials)
    return {
      ...checked,
      runs: this.#runs(ready.backend, model.name),
      ...this.#priceKind(call.task, ready.backend, model.id, checked),
      ...(here ? { here: { model: model.id, on: ready.backend } } : {}),
    }
  }

  /**
   * Where each task goes now for `account` in a picture of `recipe` where nobody chose a model for it, for a run being
   * started to carry (`TaskCall.named`); nowhere for a task that nothing can do yet. `quoted` adds what each asks.
   */
  named(asked: Recipe, account: string | undefined): NamedPlaces {
    const recipe = this.currentRecipe(asked)
    const tasks = new Set([...this.#catalogs.values()].flatMap((c) => c.models.flatMap((m) => capabilitiesOf(c, m.id))))
    return Object.fromEntries(
      [...tasks].flatMap((task) => {
        const chosen = this.#choose({ task, recipe, width: 0, height: 0, ...(account === undefined ? {} : { account }) })
        return isChosen(chosen) ? [[task, this.#namedAt(recipe, chosen)]] : []
      }),
    )
  }

  /** `chosen` for a task of a picture made with `recipe`, as a run carries it, without what the task costs there. */
  #namedAt({ output, model: own, tier, width, height, duration, ...recipe }: Recipe, chosen: Chosen): NamedPlace {
    const { ready, model } = chosen
    const card = { output, model: own, tier, width, height, duration }
    const rate = rateOf(model)
    return {
      backend: ready.backend,
      name: this.#nameAt(chosen),
      model: model.id,
      tier: tierOn(model, { ...recipe, ...card }),
      card,
      ...(this.#paid(chosen) ? { paid: rate ? { rate } : {} } : {}),
    }
  }

  /** `chosen` as a run of `call` carries it (`#namedAt`), with what the task asks there if it is not free (`#cost`). */
  async #priced(call: TaskCall, chosen: Chosen): Promise<NamedPlace> {
    const place = this.#namedAt(this.currentRecipe(call.recipe), chosen)
    if (!place.paid) return place
    const cost = await this.#cost(call, chosen, place.card)
    return { ...place, paid: { ...place.paid, ...(cost ? { cost } : { untold: true }) } }
  }

  /** `named`, just made for `recipe` and `account`, with what each place that is not free asks for its task (`#cost`). */
  async quoted(named: NamedPlaces, recipe: Recipe, account: string | undefined): Promise<NamedPlaces> {
    const places = Object.entries(named).map(async ([task, place]): Promise<[string, NamedPlace]> => {
      if (!place.paid) return [task, place]
      const call = { task, recipe, named, width: 0, height: 0, ...(account === undefined ? {} : { account }) }
      const chosen = this.#choose(call)
      return [task, isChosen(chosen) ? await this.#priced(call, chosen) : place]
    })
    return Object.fromEntries(await Promise.all(places))
  }

  /**
   * What the task of `call` asks at `chosen` for a picture of `card`'s size, as the place's own check tells it; none
   * where that check tells no price or fails, which the task itself then does with its reason.
   */
  async #cost(asked: TaskCall, chosen: Chosen, card: NamedPlace['card']): Promise<Cost | undefined> {
    const { task, recipe, account, inputPictures } = asked
    const { output, width, height, duration } = card
    const call: TaskCall = {
      task,
      recipe,
      kind: output,
      width,
      height,
      ...(inputPictures === undefined ? {} : { inputPictures }),
      ...(output === 'image' ? {} : { duration }),
      ...(account === undefined ? {} : { account }),
    }
    const checked = await this.#checkAt(call, chosen).catch(() => undefined)
    // A step may resize its input to the only size the model prices. Don't lose its quote just because
    // the original card is outside that range.
    if (!checked?.cost && (asked.kind || inputPictures !== undefined) && (width !== asked.width || height !== asked.height))
      return (await this.#checkAt(asked, chosen).catch(() => undefined))?.cost
    return checked?.cost
  }

  /** What `chosen` says of `call` when it reads all of its picture. */
  #checkAt(call: TaskCall, chosen: Chosen): Promise<CallCheck> {
    const instructed = call.task === 'instruct-edit' || shownFor(chosen.model, call.task)
    return instructed ? this.#instructCheck(call, chosen, call, null) : this.#taskCheck(call, chosen)
  }

  /**
   * `spec` edited as its prompt says, on a model that offers `instruct-edit`: `model`, or else the one a task would get
   * (see #choose), for `account` (`Call.account`), with what its run's checks `named` (`TaskCall.named`). The region goes
   * to it as its reference picture, within its limits and sizes; see redraw.ts.
   */
  async instruct(
    recipe: Recipe,
    account: Account | undefined,
    model: string | undefined,
    named: NamedPlaces,
    spec: InstructSpec,
    codec: Codec,
    signal: AbortSignal,
    progress: (progress: RunProgress) => void,
    pay?: Paying,
  ): Promise<Redrawn[]> {
    const call: TaskCall = {
      task: 'instruct-edit',
      recipe,
      ...(model ? { model } : {}),
      named,
      width: spec.input.width,
      height: spec.input.height,
      ...(account === undefined ? {} : { account: account.id, accountName: account.name }),
    }
    return this.#instructed(call, spec, codec, signal, progress, pay)
  }

  /** `spec` edited by the model `call` goes to, which changes a picture as words say, with its mask as that model is shown one. */
  async #instructed(
    call: TaskCall,
    spec: InstructSpec,
    codec: Codec,
    signal: AbortSignal,
    progress: (progress: RunProgress) => void,
    pay: Paying | undefined,
  ): Promise<Redrawn[]> {
    const chosen = await this.#chosen(call, signal, progress, async (chosen) =>
      times(await this.#instructCheck(call, chosen, spec.input, spec.mask && maskBox(spec.mask)), spec.count),
    )
    const on = chosen.model
    const seeded = on.takes?.includes('seed') ?? true
    // Every call goes to the model chosen above, whose sizes the plan was made for.
    const engine: InstructEngine = (reference, size, ask, report) =>
      this.#pictured({ ...call, model: on.id, ...ask, ...size }, 'references', [reference], codec, signal, report, pay, seeded)
    const [sizes, shown] = [on.limits?.sizes, shownIn(on, call)]
    return instruct(seeded ? spec : { ...spec, seed: null }, {
      codec,
      engine,
      limits: engineLimits(on.limits),
      ...(sizes ? { sizes } : {}),
      ...(shown ? { shown } : {}),
      free: !this.#paid(chosen),
      plain: this.#plainInputs(chosen.ready.backend, on.id),
      progress,
    })
  }

  /**
   * `spec.input` without what `spec.mask` marks, by a model that offers `erase`: `model`, or else the one a task would
   * get (see #choose), for `account` (`Call.account`), with what its run's checks `named` (`TaskCall.named`); see redraw.ts.
   */
  async erase(
    recipe: Recipe,
    account: Account | undefined,
    model: string | undefined,
    named: NamedPlaces,
    spec: EraseSpec,
    codec: Codec,
    signal: AbortSignal,
    progress: (progress: RunProgress) => void,
    pay?: Paying,
  ): Promise<Redrawn> {
    const { width, height } = spec.input
    const call: TaskCall = {
      task: 'erase',
      recipe,
      ...(model ? { model } : {}),
      named,
      width,
      height,
      ...(account === undefined ? {} : { account: account.id, accountName: account.name }),
    }
    const goes = await this.#awaitPlace(call, signal, progress, (chosen) => this.#checkAt(call, chosen))
    if (goes instanceof Error) throw goes
    if (shownFor(goes.model, call.task)) {
      const asked = { ...call, model: goes.model.id }
      const [made] = await this.#instructed(asked, { ...spec, prompt: '', seed: null }, codec, signal, progress, pay)
      return made!
    }
    const engine: EraseEngine = (picture, hole) => this.#pictured(call, 'media', [picture, hole], codec, signal, progress, pay)
    return erase(spec, { codec, engine })
  }

  /** Runs `call` on `pictures`, handed over as its media or its references, and reads the picture it makes. */
  async #pictured(
    call: TaskCall,
    as: 'media' | 'references',
    pictures: Bitmap[],
    codec: Codec,
    signal: AbortSignal,
    progress: (progress: RunProgress) => void,
    pay: Paying | undefined,
    seeded = true,
  ): Promise<Redrawn> {
    // The kernel's own: `task` hands the backend copies of them.
    const dir = await mkdtemp(join(tmpdir(), 'picreation-task-'))
    try {
      const files = pictures.map((_, i) => join(dir, `${i}.png`))
      await Promise.all(files.map(async (file, i) => writeFile(file, await codec.encode(pictures[i] as Bitmap))))
      const out = join(dir, 'out')
      await mkdir(out)
      const made = await this.task({ ...call, [as]: files }, out, signal, progress, pay)
      const picture = made.outputs.find((output) => output.kind === 'image')
      if (!picture) throw new Error('引擎没有返回图片')
      return {
        bitmap: await codec.read(picture.file),
        ...(seeded && made.seed !== undefined ? { seed: made.seed } : {}),
        ...(made.cost ? { cost: made.cost } : {}),
        ...(made.note ? { note: made.note } : {}),
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

  /**
   * Whether `instruct` would edit a picture of `size`, through `mask` when given (a mask, or the box of what a mask not
   * written yet changes), for `account`: what its call would cost, who would run it, and a `note` when the model draws
   * it smaller. With `named` for a call of a run (`TaskCall.named`).
   */
  async checkInstruct(
    recipe: Recipe,
    account: string | undefined,
    model: string | undefined,
    size: Size,
    mask: Bitmap | Box | null,
    named?: NamedPlaces,
  ): Promise<CallCheck> {
    const call: TaskCall = {
      task: 'instruct-edit',
      recipe,
      ...(model ? { model } : {}),
      ...(named ? { named } : {}),
      width: size.width,
      height: size.height,
      ...(account === undefined ? {} : { account }),
    }
    return this.#checked(call, (chosen) => this.#selectionCheck(call, chosen, size, mask))
  }

  /** `#instructCheck` through `mask`, or the box of one; one that lets nothing through makes no call. */
  async #selectionCheck(call: TaskCall, chosen: Chosen, size: Size, mask: Bitmap | Box | null): Promise<CallCheck> {
    const box = mask && 'data' in mask ? maskBox(mask) : mask
    return mask && !box ? { ok: true } : this.#instructCheck(call, chosen, size, box)
  }

  async #instructCheck(
    call: TaskCall,
    { ready, model }: Chosen,
    size: Size,
    box: Box | null,
  ): Promise<CheckResult & { runs?: ModelOnBackend; note?: string }> {
    const plan = instructPlan(size, box, engineLimits(model.limits), model.limits?.sizes, shownIn(model, call))
    if (typeof plan === 'string') return { ok: false, reason: plan }
    const task = this.#currentCall({ ...call, model: model.id, references: ['reference.png'], ...plan.pass.size })
    const result = await this.#checkPlan(ready, taskRequest(task, ready.catalog, model, ''))
    const runs = this.#runs(ready.backend, model.name)
    const kind = this.#priceKind(call.task, ready.backend, model.id, result)
    return { ...result, runs, ...kind, ...(plan.note ? { note: plan.note } : {}) }
  }

  /**
   * Runs a task on the model `checkTask` names, into `dir`, an empty folder the caller owns and later removes. The
   * backend works in a folder of its plugin's own, with copies of the files the task names, since those may be in a
   * folder only another plugin or the kernel reaches, such as an edit step's; what it makes is moved into `dir`. On a
   * cloud model `pay` keeps its request.
   */
  async task(call: TaskCall, dir: string, signal: AbortSignal, progress: (progress: RunProgress) => void, pay?: Paying): Promise<Made> {
    const { ready, model, inputPictures } = await this.#chosen(call, signal, progress)
    const own = await this.#folder(ready.backend, 'task')
    try {
      // A copy-on-write clone where the file system makes one, so a video is not copied byte by byte.
      const copies = (files: string[] | undefined, kind: string) =>
        files &&
        Promise.all(
          files.map(async (named, i) => {
            const file = await this.#upright(named)
            const copy = join(own, `${kind}-${i}-${basename(file)}`)
            await copyFile(file, copy, constants.COPYFILE_FICLONE)
            return copy
          }),
        )
      const [media, references] = await Promise.all([copies(call.media, 'media'), copies(call.references, 'reference')])
      // The step still owns the originals while its backend is quoting. Only these private copies will be sent.
      if (media && inputPictures !== undefined && (await countInputPictures(media)) > inputPictures)
        throw new RunFailure('提交前输入图片数量已增加，请重新确认价格')
      const out = join(own, 'out')
      await mkdir(out)
      const started = Date.now()
      let last = 0
      const current = this.#currentCall(call)
      // A planning hint is not part of the paid request, whose identity must survive a restart.
      delete current.inputPictures
      if (media) current.media = media
      if (references) current.references = references
      const request = taskRequest(current, ready.catalog, model, out)
      let handed: JobState | undefined
      const made = await this.#request(
        ready,
        request,
        {
          signal,
          ...(call.account ? { account: { id: call.account, name: call.accountName ?? call.account } } : {}),
          // On a machine a task runs again after a restart rather than being picked up, as an edit step does: nothing is
          // kept but what lets its files go once they are moved, and the request is cancelled as the kernel stops.
          submitted: (state) => void (handed = state),
          progress: (p) => {
            const now = estimated(p, (Date.now() - started) / 1000, model.seconds, last)
            last = now.fraction
            progress(now)
          },
        },
        pay,
      )
      const moved = async (file: string) => {
        const to = join(dir, relative(out, file))
        await mkdir(dirname(to), { recursive: true })
        await rename(file, to)
        return to
      }
      const outputs: Output[] = []
      for (const o of made.outputs) {
        const file = await moved(o.file)
        outputs.push(o.kind === 'video' && o.poster ? { ...o, file, poster: await moved(o.poster) } : { ...o, file })
      }
      if (handed !== undefined) await this.#calls.taken?.(ready.backend, handed)
      return { ...made, outputs }
    } finally {
      await rm(own, { recursive: true, force: true })
    }
  }

  /**
   * Runs a request on `backend` as it is, for a worker's client, which chose the backend and resolved the recipe
   * already: in a new folder of the backend's own, which `request` makes it in, with its preview file there. `take`
   * takes what it made before the folder is removed. A backend still starting is waited for, as a run asked for at
   * launch is.
   */
  async run<T>(
    backend: string,
    request: (dir: string) => Promise<Omit<GenerateRequest, 'dir' | 'preview'>>,
    call: { signal: AbortSignal; progress(progress: Progress): void; preview(png: Uint8Array): void },
    take: (made: Made) => Promise<T>,
  ): Promise<T> {
    const { signal } = call
    await this.#settled(signal, () => this.#catalogOf(backend).ready)
    // A worker is no one's server: what it signs in with is its owner's (`unnamed`).
    const ready = this.#reach(backend, undefined)
    const dir = await this.#folder(backend, 'job')
    try {
      const out = join(dir, 'out')
      await mkdir(out)
      const asked: GenerateRequest = { ...(await request(dir)), dir: out, preview: join(dir, 'preview') }
      const made = await this.#request(ready, asked, {
        signal,
        // A job a worker's restart stopped is reported interrupted rather than picked up, so there is nothing to keep.
        submitted: () => undefined,
        progress: ({ preview: rewritten, ...p }) => {
          call.progress(p)
          // Read at once, before the next preview replaces the file; one that cannot be read is only a missed look.
          if (rewritten)
            readFile(join(dir, 'preview')).then(call.preview, (error: unknown) =>
              console.warn(`[jobs] could not read a preview: ${String(error)}`),
            )
        },
      })
      return await take(made)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

  /** Whether `backend` as it is would run `request`, for a worker's client, which chose the backend. */
  checkOn(backend: string, request: GenerateRequest): Promise<CheckResult> {
    return this.#checkPlan(this.#reach(backend, undefined), request)
  }

  /** `backend`'s own form of `request`, for a worker's client; null when it has none. */
  describeOn(backend: string, request: GenerateRequest): Promise<RequestDescription | null> {
    return this.#reach(backend, undefined).calls.describe(backend, request)
  }

  /**
   * Puts what `job`'s first picture would be sent as into the engine's own editor, on the backend its model runs on,
   * and answers the address of the page that shows it. The request is built as `pipeline` builds it: nothing is
   * uploaded and nothing is paid for. Only an engine on this computer: one on a server or a remote machine saves what
   * it is handed where everyone using that machine sees it, and its page is out of reach of the person anyway.
   */
  async edit(job: Job, assetPath: (asset: string) => string | null): Promise<{ url: string }> {
    const owner = this.#placeOf(job.recipe.model, job.account)
    if (owner === undefined) throw new KernelError('unavailable', '没有可运行此模型的引擎或平台')
    if (!this.#edits.has(owner)) throw new KernelError('invalid', NO_EDITOR)
    const declared = this.#declared.find((d) => d.id === owner)
    if (declared?.machine !== undefined) {
      const engine = this.#catalogs.get(owner)?.engine?.name ?? declared.name
      throw new KernelError(
        'forbidden',
        `仅本机：${pageElsewhere(engine, declared.machine === SERVER_MACHINE ? '服务器上' : '远程机器上')}`,
      )
    }
    const to = this.#to(owner)
    if (!to.edit) throw new KernelError('invalid', NO_EDITOR)
    const on = this.#reach(owner, job.account)
    const problem = speechBlocker(on.catalog, job.recipe, declared)
    if (problem) throw new KernelError('refused', problem)
    const request = await this.#handed(owner, requestFor(job, 0, on.catalog, assetPath, join(this.#requests.root, 'run')))
    this.#verify(job, on)?.()
    return to.edit(owner, request)
  }

  /** The plugin that declares `backend`; none until the plugins are found. */
  pluginOf(backend: string): string | undefined {
    return this.#declared.find((d) => d.id === backend)?.plugin
  }

  /** The backends of plugin `plugin` turned on, this computer's and remote machines', each with the machine it runs on, if one. */
  ofPlugin(plugin: string): { id: string; machine?: string }[] {
    return this.#declared.flatMap(({ id, plugin: of, machine }) =>
      of !== plugin ? [] : machine === undefined ? [{ id }] : [{ id, machine }],
    )
  }

  /** A new folder for one call of `backend`, in its plugin's folder of calls. */
  #folder(backend: string, kind: string): Promise<string> {
    const plugin = this.pluginOf(backend)
    if (plugin === undefined) throw new Error(`找不到运行位置「${backend}」：在「运行于」中重选`)
    return this.#requests.folder(plugin, kind)
  }

  /**
   * The model a task runs on: the one the user chose; else the one the run's check named, unless the picture's own model
   * is another by now; else the recipe's, when it can do the task; else the first that can on a ready local backend, in
   * the order `PREFERS` gives the task, then on a ready cloud one, the named one first. While a local one that may do it is still starting, or has not said which models it runs, the task
   * waits for it: no cloud one is taken by itself but what the run's check named, or with `now`, for the person to
   * choose. A small tool goes to nothing that costs, nor to a model that draws the picture anew with the selection marked
   * on it, unless the user chose it, whatever a check named (`SMALL_TOOLS`), and a `free` call to no platform at all. An error says why there is none: what a backend able to do it, or its model,
   * lacks, that a platform which may is still `Starting`, or that none offers it, which it says too of a platform that
   * lacks something where an engine here could be set up for it.
   */
  #choose(asked: TaskCall, now = false): Chosen | Waiting | Error {
    const call = this.#currentCall(asked)
    const verb = capabilityVerb(call.task)
    const small = SMALL_TOOLS.has(call.task)
    /**
     * The first model of `backend` that can do the task, or model `id` when it can: for a small tool one that costs nothing
     * before others, and of those one that lacks nothing.
     */
    const able = (backend: string | undefined, id?: string) => {
      const catalog = backend === undefined ? undefined : this.#catalogs.get(backend)
      if (backend === undefined || !catalog) return undefined
      const can = catalog.models.filter(
        (m) =>
          (id === undefined || m.id === id) &&
          capabilitiesOf(catalog, m.id).includes(call.task) &&
          (!!call.model || goesByItself(m, call.task)),
      )
      const free = small ? can.filter((m) => this.#free(backend, m)) : []
      const of = free.length ? free : can
      return of.find((m) => !m.lacking?.length) ?? of[0]
    }
    if (call.model) {
      // A model the user chose is not swapped for another behind their back: it runs the task, or its reason shows.
      const owner = call.on ?? this.#placeOf(call.model, call.account)
      // Several backends offering it with none chosen is not a missing model: the person picks where it runs.
      if (owner === undefined) return this.#unplaced({ model: call.model, refs: call.recipe.refs })
      const model = this.#catalogs.get(owner)?.models.find((m) => m.id === call.model)
      if (!model) return this.#coming(call) ? new Starting() : new Error(`找不到模型「${call.model}」`)
      if (!able(owner, model.id)) {
        // One this computer cannot run is offered for no task there, whatever it can do elsewhere.
        const elsewhere = () => [...this.#catalogs.keys()].some((id) => id !== owner && able(id, model.id))
        return new Error(model.unfit === undefined ? `「${model.name}」不能${verb}` : unfitWhy(model.unfit, elsewhere()))
      }
      const ready = this.#usable(owner, call.account)
      return ready instanceof Error ? ready : { ready, model }
    }
    const was = call.named?.[call.task]
    // A machine billed by the time runs only what the person sent there: a task is never moved onto one.
    const where = (cloud: boolean) => this.#declared.filter((d) => !d.billed && !!this.#catalogs.get(d.id)?.cloud === cloud)
    const local = where(false)
    const prefers = PREFERS[call.task]
    const away = (d: DeclaredBackend) => Number(d.machine !== undefined && d.machine !== SERVER_MACHINE)
    if (prefers) {
      // The level the task runs at is the model's first; a model that names none counts as an ordinary one.
      const level = (d: DeclaredBackend) => {
        const model = able(d.id)
        return QUALITY_LEVEL_IDS.indexOf(qualityLevel(model?.tiers[0] ?? 'standard', model) ?? 'standard')
      }
      // A remote machine's stay behind this computer's, however good: the picture would have to travel there and back.
      local.sort((a, b) => away(a) - away(b) || (prefers === 'best' ? level(b) - level(a) : level(a) - level(b)))
    }
    const namedFirst = (of: DeclaredBackend[]) =>
      of.map((d): [string] => [d.id]).sort(([a], [b]) => Number(b === was?.backend) - Number(a === was?.backend))
    const own: [string | undefined, string] = [this.#placeOf(call.recipe.model, call.account), call.recipe.model]
    const there: [string, string][] = was ? [[was.backend, this.#now('model', was.model)]] : []
    const tries: [string | undefined, string?][] = this.#moved(call)
      ? [own, ...namedFirst(local), ...there, ...namedFirst(where(true))]
      : [...there, own, ...namedFirst(local), ...namedFirst(where(true))]
    // Why the engine here made for a small tool does not run comes before what a platform lacks.
    const here = this.#engineProblem(call.task)
    // A backend that could do the task but cannot run now says what would let it, so the user is not left at a dead end.
    let blocked: string | undefined
    let passed = false
    let waitsFor = now ? undefined : this.#untold(call)
    for (const [backend, id] of tries) {
      const catalog = backend === undefined ? undefined : this.#catalogs.get(backend)
      if (id === undefined && catalog?.cloud && waitsFor !== undefined) break
      const model = able(backend, id)
      if (!backend || !catalog || !model || (catalog.cloud && call.free)) continue
      const name = this.#declared.find((d) => d.id === backend)?.name ?? backend
      const why = (reason: string) => `「${name}」能${verb}：${reason}`
      const setUp = catalog.cloud && (here || this.#installable(call.task))
      if (model.lacking?.length) {
        if (!setUp) blocked ??= why(model.note ?? `缺少 ${model.lacking.join('、')}`)
        continue
      }
      const ready = this.#usable(backend, call.account)
      const starts = ready instanceof Starting
      if (small && !this.#free(backend, model) && (starts || !(ready instanceof Error))) {
        passed = true
        continue
      }
      if (!(ready instanceof Error)) return { ready, model, ...(blocked === undefined ? {} : { blocked }) }
      if (!now && starts) waitsFor ??= name
      else if (!setUp) blocked ??= why(ready.message)
    }
    if (waitsFor !== undefined) return { waitsFor }
    if (blocked !== undefined) return new Error(blocked)
    if (this.starting()) return new Starting()
    if (here) return new Error(`「${here.name}」能${verb}：${here.problem}`)
    // Nothing names a platform here: an agent reads this too, and only the person may send a picture to one.
    const other = local.flatMap((d) => this.#catalogs.get(d.id)?.models.filter((m) => !goesByItself(m, call.task)) ?? [])[0]
    if (other) return new Error(`「${other.name}」也能${verb}：在「模型」中选择`)
    if (passed && !call.free) return new Error(`没有能${verb}的免费引擎：在「引擎与平台」中安装`)
    return new Error(`没有能${verb}的模型：在「引擎与平台」中安装引擎${call.free ? '' : '或启用平台'}`)
  }

  /** The engines of this machine, each with its library and why it does not run, as the page's rules for a tool read them. */
  #engines(): Pick<BackendSummary, 'id' | 'name' | 'ready' | 'problem' | 'library'>[] {
    return this.#declared.flatMap((d) => {
      const catalog = this.#catalogs.get(d.id)
      if (!ownMachine(d) || catalog?.cloud) return []
      const library = this.#libraries.get(d.id)
      const problem = catalog?.ready ? undefined : catalog?.problem
      const ready = !!catalog?.ready
      return [{ id: d.id, name: d.name, ready, ...(problem === undefined ? {} : { problem }), ...(library ? { library } : {}) }]
    })
  }

  /** Why no engine of this machine does small tool `task`, as the page asks (`engineProblem`). */
  #engineProblem(task: Capability): ReturnType<typeof engineProblem> {
    const backends = this.#engines()
    const models = backends.flatMap(({ id }) => {
      const catalog = this.#catalogs.get(id)
      return (catalog?.models ?? []).map((m) => ({ backend: id, capabilities: capabilitiesOf(catalog!, m.id) }))
    })
    return engineProblem({ models, backends }, task)
  }

  /** Whether an engine of this machine offers to download a model for `task`, or has it (`engineForTask`, as the page asks). */
  #installable(task: Capability): boolean {
    return this.#engines().some((b) => modelForTask(b.library, task) !== undefined)
  }

  /**
   * What a run of `asked` goes to (`#awaitPlace`). One that names nothing its check said is refused what costs money,
   * whose price the task's check or `instruction` finds out.
   */
  async #chosen(
    asked: TaskCall,
    signal: AbortSignal,
    progress: (progress: RunProgress) => void,
    instruction?: (chosen: Chosen) => Promise<CallCheck>,
  ): Promise<Chosen & { inputPictures?: number }> {
    const { media, inputPictures: _planned, ...task } = asked
    const call: TaskCall = { ...task, named: asked.named ?? {} }
    const check = instruction ?? ((chosen: Chosen) => this.#taskCheck(call, chosen))
    const chosen = await this.#awaitPlace(call, signal, progress, check)
    if (chosen instanceof Error) throw chosen
    if (!instruction) {
      // An app-marked selection comes as a reference. A step passing its own mask needs a model that takes it.
      if (shownFor(chosen.model, call.task) && !call.references) throw new RunFailure(`「${chosen.model.name}」不支持选区，请换一个模型`)
      // Even without a budget, a task must still fit its displayed price. Files can change while it waits.
      if (this.#paid(chosen)) call.inputPictures = media ? await countInputPictures(media) : 0
    }
    const refused = await this.#notAgreed(call, chosen, () => check(chosen))
    if (refused) throw refused
    return call.inputPictures === undefined ? chosen : { ...chosen, inputPictures: call.inputPictures }
  }

  /**
   * What `call` goes to (`#choose`), once the engines that may take it have started, which it says by `progress` that it
   * waits for; or why nothing takes it. Fails when one takes longer than `ms`, with what the person may press instead,
   * at the price `check` finds out.
   */
  async #awaitPlace(
    call: TaskCall,
    signal: AbortSignal,
    progress: (progress: RunProgress) => void,
    check: (chosen: Chosen) => Promise<CallCheck>,
    ms?: number,
  ): Promise<Chosen | Error> {
    const waiting = () => {
      const goes = this.#choose(call)
      return goes instanceof Error || isChosen(goes) ? undefined : goes
    }
    const first = waiting()
    if (first) progress({ fraction: 0, waits: await this.#wait(call, first, check) })
    await this.#settled(
      signal,
      () => isChosen(this.#choose(call)),
      () => this.#coming(call) || !!waiting(),
      ms,
    )
    if (first) progress({ fraction: 0 })
    const goes = this.#choose(call)
    if (goes instanceof Error || isChosen(goes)) return goes
    const { instead } = await this.#wait(call, goes, check)
    throw new RunFailure(`「${goes.waitsFor}」仍在启动：稍后重试`, { instead })
  }

  /** Whether running `model` on `backend` costs nothing. */
  #free(backend: string, model: ModelChoice): boolean {
    return costsNothing({ cloud: !!this.#catalogs.get(backend)?.cloud, billed: this.#billed(backend) }, model)
  }

  /** Whether running on `chosen` costs money. */
  #paid({ ready, model }: Chosen): boolean {
    return !this.#free(ready.backend, model)
  }

  /** Whether the person gave the picture another model since the run `call` is of was started, which counts while none is chosen for the task. */
  #moved(call: TaskCall): boolean {
    const was = this.#was(call)
    return !call.model && was !== undefined && this.#now('model', was.card.model) !== this.#now('model', call.recipe.model)
  }

  /** Whether `chosen` is the place and model the check of the run `call` is of named for its task. */
  #sameAsShown(call: TaskCall, { ready, model }: Chosen): boolean {
    const was = this.#was(call)
    return was?.backend === ready.backend && this.#now('model', was.model) === model.id
  }

  /**
   * What `chosen` asked by the hour as `call`'s run was started, and what it asks now, for the same model of a server: it
   * prices a run at how long the model's last ones took, which moves with each. Undefined anywhere else.
   */
  #rates(call: TaskCall, chosen: Chosen): [Cost, Cost] | undefined {
    const [was, now] = [this.#was(call)?.paid?.rate, rateOf(chosen.model)]
    return was && now && this.#sameAsShown(call, chosen) ? [was, now] : undefined
  }

  /**
   * Whether `chosen` asks no more for `call`'s task than its run's check said. Both prices are for a picture of the size
   * it had then, so only what the place asks tells them apart; what the whole step comes to is held to its own
   * (`EditSteps.check`). One told then and not now, or now and not then, is not the price they were shown. Where neither
   * is known, only the same place, model and quality do. A model that lists no price asks what its check tells, `told`.
   */
  async #asShown(call: TaskCall, chosen: Chosen, told: () => Promise<Cost | undefined>): Promise<boolean> {
    if (call.prices) {
      const cost = chosen.model.prices?.length ? undefined : await told()
      return asksNoMore(call.prices, cost ? [perRun(cost)] : chosen.model.prices)
    }
    const was = this.#was(call)
    if (!was?.paid) return false
    const same = this.#sameAsShown(call, chosen)
    if (was.paid.calls) {
      const quote = call.stepIndex === undefined ? undefined : was.paid.calls[call.stepIndex]
      if (!quote || !same || was.tier !== tierOn(chosen.model, this.currentRecipe(call.recipe))) return false
      const now = await told()
      return quote.cost ? now?.currency === quote.cost.currency && now.amount <= quote.cost.amount : !now
    }
    const [before, now] = this.#rates(call, chosen) ?? [was.paid.cost, await this.#cost(call, chosen, was.card)]
    if (before) return now?.currency === before.currency && now.amount <= before.amount
    return !(was.paid.untold && now) && same && was.tier === tierOn(chosen.model, this.currentRecipe(call.recipe))
  }

  /**
   * Why a run does not go on to `chosen`, which costs money the person did not agree to (`#asShown`), and what trying
   * again costs, as `check` tells. Null when it goes on, as for a check of theirs.
   */
  async #notAgreed(call: TaskCall, chosen: Chosen, check: () => Promise<CheckResult>): Promise<RunFailure | null> {
    if (!call.named || !this.#paid(chosen)) return null
    let checked: Promise<CheckResult> | undefined
    const once = () => (checked ??= check())
    // A check that fails tells no price either.
    const told = () =>
      once().then(
        ({ cost }) => cost,
        () => undefined,
      )
    if (await this.#asShown(call, chosen, told)) {
      if (!call.reserved && !this.#was(call)?.paid?.calls) return null
      const { ok, reason, cost } = await once()
      if (!ok) return new RunFailure(reason ?? '当前模型不能运行这一步：换一个模型')
      if (!call.reserved || (cost?.currency === call.reserved.currency && cost.amount <= call.reserved.amount)) return null
    }
    const { ok, reason, cost } = await once()
    if (!ok && reason) return new RunFailure(reason)
    const since = this.#sinceShown(call, chosen, cost)
    return new RunFailure(dearerWords(since, cost ? [cost] : []), { retry: await this.#offer(call, chosen, cost, since.to) })
  }

  /**
   * What changed since the run `call` is of was started, by who changed it, and what takes the task now, at `cost` where
   * that is known, where `why` does not name it.
   */
  #sinceShown(call: TaskCall, chosen: Chosen, cost: Cost | undefined): { why: string; to?: string } {
    const { ready, model, blocked } = chosen
    const place = this.#nameAt(chosen)
    const verb = verbOf(call)
    const recipe = this.currentRecipe(call.recipe)
    const was = this.#was(call)
    const [same, moved] = [this.#sameAsShown(call, chosen), this.#moved(call)]
    // The person sees to it, by the picture's settings or the step's.
    const own = model.id === recipe.model || !!call.model
    const tier = tierOn(model, recipe)
    const there = was?.backend === ready.backend
    if (moved && (own || (same && was?.tier !== tier)))
      return { why: `图片的模型已改为「${this.#nameOf(recipe)}」`, ...(there ? {} : { to: place }) }
    if (same && own && was?.tier !== tier) return { why: `图片的质量已改为「${levelOf(tier, model) ?? tier}」` }
    if (same && !cost) return { why: `「${place}」现在价格未知` }
    if (same && was?.paid?.untold) return { why: `运行前未显示「${place}」的价格` }
    if (same) return { why: `「${place}」已涨价` }
    if (call.prices?.length) return { why: `「${place}」${cost ? '的价格已更改' : '现在价格未知'}` }
    if (call.model) return { why: `运行前未显示「${place}」的价格` }
    if (there) return { why: `「${place}」原来的模型不能再${verb}`, to: model.name }
    // An engine that stopped may give its last lines after its reason.
    return { why: blocked?.split('\n')[0] ?? (was ? `「${was.name}」不能再${verb}` : `没有能${verb}的本机模型`), to: place }
  }

  /** Whether `backend` is a machine's that is paid for by the time. */
  #billed(backend: string): boolean {
    return this.#declared.some((d) => d.id === backend && d.billed)
  }

  /** `call` with its model and its recipe's named as recipes name them now (`currentRecipe`). */
  #currentCall(call: TaskCall): TaskCall {
    return { ...call, recipe: this.currentRecipe(call.recipe), ...(call.model ? { model: this.#now('model', call.model) } : {}) }
  }

  /**
   * The backend `recipe`'s model runs on, ready to take a request; the reason, thrown, when there is none or it is not
   * ready. With `handed`, for a request handed over before (see `#usable`).
   */
  #ready(recipe: Named, account: string | undefined, handed = false): Ready {
    const { model } = recipe
    const place = this.#placeOf(model, account)
    if (place === undefined) {
      if (this.#offering(model).length || this.#coming({ model })) throw this.#unplaced(recipe)
      // Said as the picture's state, with no way to look for the model: a picture that lacks its model is changed to the
      // default model, or with none that can run, the way on is an engine or a platform.
      throw new ModelMissing(runnableModels(this.info(account)).length ? this.#unoffered(recipe) : '还没有能生成的模型')
    }
    const now = this.#now('model', model)
    const lacks = () => !this.#catalogOf(place).models.some((m) => m.id === now)
    // Before whether the place is ready, and only where something would get the model there: that connects a machine
    // too. Anywhere else, a place that has not reported says so rather than that it lacks the model.
    const lacking = this.#proxies.get(place)?.lacking
    if (!handed && lacking && lacks()) throw lacking(place, now)
    const ready = this.#reach(place, account, handed)
    if (lacks()) throw this.#lacking(place, recipe)
    return ready
  }

  /**
   * Why the place `recipe`'s model runs on for `account` cannot make it as it stands (`fitBlocker`), or its values for
   * the model's own fields do not fit them (`fieldsProblem`); null when it can.
   */
  #unfit(recipe: Recipe, account: string | undefined): string | null {
    const r = this.currentRecipe(recipe)
    const place = this.#placeOf(r.model, account)
    const catalog = place === undefined ? undefined : this.#catalogs.get(place)
    return place !== undefined && catalog ? this.#unfitOn(place, catalog, r) : null
  }

  /** Why `catalog`, of backend `backend`, cannot make `recipe` as it stands (`#unfit`); null when it can. */
  #unfitOn(backend: string, catalog: BackendCatalog, recipe: Recipe): string | null {
    const plugin = this.pluginOf(backend)
    const values = plugin === undefined ? undefined : currentValues(recipe)?.[plugin]
    return (
      fitBlocker(catalog, recipe) ??
      fieldsProblem(
        catalog.models.find((m) => m.id === recipe.model),
        values,
      )
    )
  }

  /** Why the actual picture inputs in a queued job do not fit the model at its selected running place. */
  #inputIssue(catalog: BackendCatalog, job: Job): string | null {
    // Text snippets have already been composed into the recipe prompt; only image roles travel in a queued job.
    if (job.recipe.creation?.studio) return creativePlan(catalog, job.recipe, job.inputs).problem ?? null
    if (job.recipe.output === 'audio' && !job.recipe.speech && !canMake(catalog, job.recipe.model, 'audio'))
      return '当前模型不支持生成音效，请重新选择模型'
    return (
      inputIssue(
        catalog,
        job.recipe.model,
        job.recipe.output,
        job.inputs.map(({ role }) => role),
      ) ??
      creativePlan(catalog, job.recipe, job.inputs).problem ??
      null
    )
  }

  /** Why `place`, chosen for `recipe`'s model, cannot run it: it does not have it now. */
  #lacking(place: string, recipe: Named): Error {
    return new Error(`「${this.#declared.find((d) => d.id === place)?.name ?? place}」现在没有模型「${this.#nameOf(recipe)}」`)
  }

  /**
   * Why a run of `recipe` for `account` would not start, so it is refused before it is queued: no backend offers its
   * model, or several do and none was chosen, or only a machine billed by the time does and the person has not sent it
   * there; or it names a file that is not in place (`readiness`), which the page shows as 缺 N 项, and a run that
   * skips the page's run button, such as several at once or the agent's, must not start without it either; or its
   * model there cannot make it as it stands (`fitBlocker`), which the page shows as 不支持. A missing file comes first,
   * as a LoRA not in place is one its backend does not offer too, and the page's way to it is to get or remove it. Null
   * when it would start, and while the backends are still starting, as a run asked for then waits for them
   * (`#started`), which refuses it then.
   */
  blocked(recipe: Recipe, account: string | undefined): string | null {
    if (this.starting()) return null
    const place = this.#placeOf(recipe.model, account)
    if (place === undefined) return this.#unplaced(recipe).message
    const current = this.currentRecipe(recipe)
    const info = this.info(account)
    // The worker would refuse it as well, but only once it is queued, and in the same words.
    const offered = info.models.find((m) => m.id === current.model && m.backend === place)
    if (offered?.approval) return notApproved(offered.approval)
    // What it lacks besides would not make it run.
    if (offered?.unfit !== undefined) return offered.unfit
    // How the picture was made is the page's to show; a run asks only for the files its recipe names, never a plugin.
    const ready = readiness(current, info, this.#files, [])
    const needs = ready && 'needs' in ready ? ready.needs.filter((n) => n.kind !== 'plugin') : []
    const first = needs[0]
    if (!first) return this.#unfit(recipe, account)
    const more = needs.length > 1 ? `等 ${needs.length} 项` : ''
    if (first.kind === 'field') return `${droppedWords(first.title)}${more}：移除后才能生成`
    // The model's note says how to get what it lacks where the 引擎与平台 cannot, such as on a ComfyUI of the user's own.
    if (first.kind === 'engine' && first.note) return first.note
    // The words the card's row says, as the plugin wrote them.
    if (first.kind === 'engine')
      return `缺少：${first.what}${more && /[A-Za-z0-9]$/.test(first.what) ? ' ' : ''}${more}，在「引擎与平台」中补齐后才能生成`
    const kind = NEED_KIND[first.kind]
    // A Latin name such as LoRA stands a space apart from the Chinese before it, as the app writes it elsewhere.
    return `缺少${/^[A-Z]/.test(kind) ? ' ' : ''}${kind}「${first.ref.name}」${more}：补齐后才能生成`
  }

  /**
   * Why `recipe`'s model runs nowhere: several backends offer it and none was chosen, only a machine billed by the time
   * does and the person has not sent it there, or none offers it.
   */
  #unplaced(recipe: Named): Error {
    const offering = this.#offering(recipe.model)
    const now = this.#now('model', recipe.model)
    // Those that offer it cannot run it, or none does: one still starting may.
    if (offering.every((id) => this.#unfitAt(id, now)) && this.#coming({ model: recipe.model })) return new Starting()
    const names = offering.map((id) => this.#declared.find((d) => d.id === id)?.name ?? id).join('、')
    if (offering.length > 1) return new Error(`「${this.#nameOf(recipe)}」可以在${names}运行：先在「运行于」中选择`)
    if (offering.length === 1) return new Error(`「${this.#nameOf(recipe)}」只能在按时计费的${names}运行：先在「运行于」中选择`)
    return new Error(`${this.#unoffered(recipe)}：在「模型库」中查找`)
  }

  #unoffered(recipe: Named): string {
    return `没有能运行「${this.#nameOf(recipe)}」的引擎或平台`
  }

  /** `recipe`'s model as people read it (`modelTitle`): as a backend offering it, the library or the recipe names it. */
  #nameOf(recipe: Named): string {
    const offered = [...this.#catalogs.values()].flatMap((c) => c.models)
    return modelTitle(offered, this.#files, recipe)
  }

  #reach(backend: string, account: string | undefined, handed = false): Ready {
    const ready = this.#usable(backend, account, handed)
    if (ready instanceof Error) throw ready
    return ready
  }

  /**
   * `backend` ready to take a request, or why it cannot, a state the page shows rather than a bug: it is `Starting`, it
   * is not ready, as one on a machine whose connection went, or its plugin's credentials are missing.
   * A request `handed` to a machine's worker before is picked up whether the machine is connected or not: the job runs
   * on there, and its proxy waits for the machine to come back.
   */
  #usable(backend: string, account: string | undefined, handed = false): Ready | KernelError {
    const catalog = this.#catalogOf(backend)
    const declared = this.#declared.find((d) => d.id === backend)
    const waits = handed && declared?.machine !== undefined
    if (!this.#reachable(backend)) return new Starting()
    if (!catalog.ready && !waits) {
      const { problem, busy } = catalog
      if ((declared && !this.#reported.has(backend)) || (!problem && busy)) return new Starting(busy)
      return new KernelError('unavailable', problem ?? '引擎尚未就绪')
    }
    const credentials = this.#credentialsOf(declared, account)
    if (credentials.missing)
      return new KernelError('unavailable', `先在「引擎与平台」中填写「${declared?.name ?? backend}」的${credentials.missing}`)
    return { backend, catalog, calls: this.#calls, credentials: credentials.values }
  }

  /** Like #ready, but first waits for the backend if it has not started yet: a run asked for at launch is not lost. */
  async #started(signal: AbortSignal, recipe: Named, account: string | undefined, handed = false): Promise<Ready> {
    const { model } = recipe
    await this.#settled(
      signal,
      () => this.#offered(model, account) || !this.#coming({ model, ...(account === undefined ? {} : { account }) }),
    )
    return this.#ready(recipe, account, handed)
  }

  /** Whether the backend `model` runs on for `account` has said it offers it. */
  #offered(model: string, account: string | undefined): boolean {
    const place = this.#placeOf(model, account)
    return place !== undefined && this.#offering(model).includes(place)
  }

  /**
   * Waits until what `asked` costs can be told: until the backend a job's model, or the one a task would go to, has said
   * what it runs. While that one starts there is no price to find, and none found would pass as free. Refuses, naming
   * it, when that takes longer than PRICE_WAIT_MS. Nothing that offers the model is no reason to wait or refuse here,
   * nor is one that runs it and is not starting: the run itself says so. That a task, done `count` times, waits shows by
   * `progress` as when it runs (`#chosen`).
   */
  async priceable(
    asked: TaskCall | Pick<Job, 'recipe' | 'account'>,
    signal: AbortSignal,
    progress: (progress: RunProgress) => void = () => undefined,
    count = 1,
  ): Promise<void> {
    const { recipe } = asked
    const call = 'task' in asked ? asked : { ...asked, model: recipe.model }
    if ('task' in asked) {
      const check = async (chosen: Chosen) => times(await this.#checkAt(asked, chosen), count)
      if (!((await this.#awaitPlace(asked, signal, progress, check, PRICE_WAIT_MS)) instanceof Starting)) return
    } else {
      const done = () => this.#offered(recipe.model, asked.account) || !this.#coming(call)
      await this.#settled(signal, done, undefined, PRICE_WAIT_MS)
      if (done()) return
    }
    const awaited = this.#awaited(call)
    const place = this.#ownerOf({ ...call, model: call.model || recipe.model })
    const late = awaited.find((d) => d.id === place) ?? (awaited.length === 1 ? awaited[0] : undefined)
    // With nothing to tell what runs the model, it may be something turned off as well as one of those starting.
    const own = call.model && !place ? `${this.#unoffered({ model: call.model, refs: recipe.refs })}：` : ''
    throw new KernelError('unavailable', `${own}${late ? `${late.name} ` : '引擎'}启动中，请稍后再试`)
  }

  /**
   * Waits until `found` holds or nothing is `starting`, for at most `ms`: a backend that reports, or ends being busy,
   * ready or with a problem, wakes it to look again.
   */
  async #settled(signal: AbortSignal, found: () => boolean, starting = () => this.starting(), ms = START_WAIT_MS): Promise<void> {
    const deadline = Date.now() + ms
    // Until every backend has said which models it runs, the one that offers the model may still be starting.
    while ((!this.#plugins || (!found() && starting())) && Date.now() < deadline && !signal.aborted) {
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer)
          this.#waiting.delete(wake)
          resolve()
        }
        const timer = setTimeout(wake, deadline - Date.now())
        this.#waiting.add(wake)
        signal.addEventListener('abort', wake, { once: true })
      })
    }
    if (signal.aborted) throw signal.reason as Error
  }

  /**
   * The backend of platform `to`, which has a job sent before, as `account` reaches it, once it is there: its model may
   * run elsewhere by now, or be gone. A job called off meanwhile is still to be cancelled, so that is no end of the wait.
   */
  async #holder(to: Platform, account: string | undefined, signal: AbortSignal): Promise<Ready> {
    await this.#settled(signal.aborted ? new AbortController().signal : signal, () => this.holds(to))
    if (!this.holds(to)) throw new PluginGone(`「${to.platform}」插件没有在运行`)
    return this.#reach(to.backend, account)
  }

  async #generate(asked: Job, assetPath: (asset: string) => string | null, hooks: GenerateHooks): Promise<void> {
    const { signal, from } = hooks
    const { count } = asked.recipe
    let place: { on: Ready; job: Job } | undefined
    for (let i = from?.index ?? 0; i < count; i++) {
      const state = i === from?.index ? from.state : undefined
      const sent = i === from?.index ? from.sent : undefined
      const machine = i === from?.index ? from.machine : undefined
      // Followed before its backend is there, so that a wait in vain leaves the job kept as well.
      const collected = sent && hooks.paid?.(i, sent.to)
      let on: Ready
      let job: Job
      try {
        if (sent) {
          if (sent.request?.creation?.studio || asked.recipe.creation?.studio) throw new Error('本机创作任务不能作为平台订单恢复')
          on = await this.#holder(sent.to, asked.account, signal)
          // What it reads was sent with it.
          job = { ...asked, inputs: [] }
        } else if (machine) {
          // Retrieve from the original worker even after the model moved or the project no longer has the first frame.
          await this.#settled(signal, () => this.#proxies.has(machine.on))
          if (!this.#proxies.has(machine.on)) throw new RunFailure('原来的远程机器不可用，未重新提交视频')
          on = this.#reach(machine.on, asked.account, true)
          job = machine.collect ? { ...asked, inputs: [] } : { ...asked, recipe: this.currentRecipe(asked.recipe) }
        } else {
          ;({ on, job } = place ??= await this.#placed(asked, signal, state !== undefined))
          if (state === undefined && job.bound) {
            // A project may have been moved or restored while this take was held. Reject links before even the price check.
            for (const { asset } of job.inputs) {
              const file = assetPath(asset)
              if (!file || !(await lstat(dirname(file))).isDirectory() || !(await lstat(file)).isFile())
                throw new RunFailure('生成输入不在项目文件夹中')
            }
          }
          if (state === undefined) {
            hooks.verifyVideo?.(job, on.backend)
            await this.#agreed(i, on, job, assetPath, hooks)
          }
        }
      } catch (error) {
        throw collected ? collected.failed(error, error) : error
      }
      const { backend, catalog, calls } = on
      const model = catalog.models.find((m) => m.id === job.recipe.model)
      const timing = !sent && state === undefined ? this.#timing(on, model, job) : undefined
      const typical = timing?.seconds ?? model?.seconds
      const dir = await this.#folder(backend, 'run')
      try {
        const request = {
          ...(sent?.request ?? requestFor(job, i, catalog, assetPath, dir)),
          dir,
          preview: join(dir, 'preview.png'),
        }
        if (!sent && state === undefined) checkDesign(job, request)
        if (job.recipe.creation?.studio && !request.creation?.studio) throw new Error('创作工具不可用，请检查本机模型和素材')
        const spec = request.creation?.studio
        if (spec) {
          if (!catalog.local || catalog.cloud || this.#proxies.has(backend)) throw new Error('请使用本机创作模型')
          signal.throwIfAborted()
        }
        if (spec?.kind === 'scene3d') {
          // Check the bytes once per distinct model, not on every preview edit or for each copy in the scene.
          const meshes = request.meshes!
          const corrections = new Map<string, LevelPlacement>()
          const enabled = spec.objects.map((o) => o.autoLevel && !o.rig)
          for (const file of new Set(meshes)) {
            signal.throwIfAborted()
            const { bytes } = await projectMesh(file, basename(file))
            if (!meshes.some((m, i) => m === file && enabled[i])) continue
            const placement = levelMesh(bytes)
            if (placement) corrections.set(file, placement)
          }
          if (corrections.size) request.meshPlacements = meshes.map((file, i) => (enabled[i] && corrections.get(file)) || null)
        }
        const restore = spec?.kind === 'annotate' ? await annotate(request, spec) : undefined
        const started = Date.now()
        let last = 0
        let kept = state
        let said: Progress = {}
        const show = (p: Progress) => {
          const elapsed = (Date.now() - started) / 1000
          const now = estimated(p, elapsed, typical, last)
          last = Math.max(0, Math.min(1, now.fraction))
          hooks.progress(wholeRun(now, elapsed, i, count))
        }
        // A backend that tells nothing while it works, as a platform's one call that answers with the picture, would
        // leave the share and the time left as its last word put them; the time since then moves them on.
        const ticking = typical === undefined ? undefined : setInterval(() => said.fraction === undefined && show(said), TICK_MS).unref()
        let made: Made
        const finish = timing?.start()
        let completed = false
        try {
          if (!collected) signal.throwIfAborted()
          made = await this.#request(
            on,
            request,
            {
              signal,
              ...(state === undefined ? {} : { state }),
              resumes: true,
              ...(hooks.account ? { account: hooks.account } : {}),
              ...(hooks.serverRate !== undefined && { serverRate: hooks.serverRate }),
              ...(hooks.verifyVideo && this.#proxies.has(on.backend) && { beforeSubmit: () => hooks.verifyVideo!(job, on.backend) }),
              ...(machine && {
                ifMissing: machine.collect
                  ? ('hold' as const)
                  : async () => {
                      // A saved key alone skipped the normal first-submission check. Reprice before uploading anything.
                      hooks.verifyVideo?.(job, on.backend)
                      const here = this.#reach(on.backend, job.account)
                      const refused = this.#unfitOn(on.backend, here.catalog, job.recipe) ?? this.#inputIssue(here.catalog, job)
                      if (refused) throw new RunFailure(refused)
                      await this.#agreed(i, here, job, assetPath, hooks)
                    },
              }),
              submitted: (s) => {
                kept = s
                return hooks.submitted(i, s)
              },
              progress: ({ preview: rewritten, ...p }) => {
                said = p
                show(p)
                // Read at once, before the next preview replaces the file. A preview that cannot be read is only a missed
                // look at the picture so far; the run goes on.
                if (rewritten)
                  readFile(request.preview).then(hooks.preview, (error: unknown) =>
                    console.warn(`[runs] could not read a preview: ${String(error)}`),
                  )
              },
            },
            collected
              ? (_to, _request, price) => {
                  collected.priced?.(price)
                  return collected
                }
              : hooks.paid && ((to, r, price) => hooks.paid?.(i, to, r, price)),
            state === undefined ? this.#verify(job, on, hooks.verifyVideo) : undefined,
          )
          if (restore) {
            signal.throwIfAborted()
            await restore(made)
          }
          completed = !signal.aborted && !made.note && (made.outputs.length === 1 || !!spec)
        } finally {
          clearInterval(ticking)
          finish?.(completed)
        }
        const seed = made.seed ?? request.seed ?? undefined
        await hooks.made(i, { ...made, ...(seed === undefined ? {} : { seed }) })
        // Only once the project has it: a store that fails leaves the request to be picked up again.
        if (kept !== undefined) await calls.taken?.(backend, kept)
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    }
  }

  /**
   * Has the run agree to what request `index` of `job` costs `on` its backend (`GenerateHooks.agreed`), where that costs
   * money: by what it says now, as its plugin may have stopped and come back with other prices since the request before.
   */
  async #agreed(
    index: number,
    { backend, catalog }: Ready,
    job: Job,
    assetPath: (asset: string) => string | null,
    { signal, agreed, paid: journal }: GenerateHooks,
  ): Promise<void> {
    const { model } = job.recipe
    await this.#settled(
      signal,
      () => this.#offering(model).includes(backend),
      () => this.#coming({ model, on: backend }),
    )
    const paid = [catalog, this.#catalogOf(backend)].some((c) => charges(c, model))
    if (!paid && !job.bound) {
      if (job.recipe.speech) {
        const price = await this.#checkOn(this.#reach(backend, job.account), job, assetPath)
        if (!price.ok || price.rate || (price.cost && price.cost.amount !== 0)) throw new RunFailure('配音不再免费或不可用，需重新确认')
      }
      return
    }
    if ((job.bound || job.recipe.speech) && (!agreed || (paid && job.bound && !job.bound.cost) || (catalog.cloud && !journal)))
      throw new RunFailure('缺少本次生成的价格或授权，未提交')
    await agreed?.(index, async (recipe) => this.#checkOn(this.#reach(backend, job.account), { ...job, recipe }, assetPath))
  }

  /** Catalog and route can change while pricing a request or preparing its files. Never reinterpret sound as speech. */
  #verify(job: Job, on: Ready, verifyVideo?: GenerateHooks['verifyVideo']): (() => void) | undefined {
    if (!job.bound && job.recipe.output !== 'audio') return verifyVideo && (() => verifyVideo(job, on.backend))
    return () => {
      if (this.#catalogs.get(on.backend) !== on.catalog || this.#placeOf(job.recipe.model, job.account) !== on.backend)
        throw new RunFailure('生成位置或模型已变，请重新确认')
      this.#checkBound(job, job, on)
    }
  }

  #checkBound(asked: Job, job: Job, { backend, catalog }: Ready): void {
    const { bound } = asked
    if (!bound && !job.recipe.speech) return
    const declared = this.#declared.find((d) => d.id === backend)
    if (job.recipe.speech) {
      const problem = speechBlocker(catalog, job.recipe, declared)
      if (problem) throw new RunFailure(problem)
      if (asked.recipe.model !== job.recipe.model || droppedFields(job.recipe, catalog.models).length)
        throw new RunFailure('配音模型或音色设置已变，请重新确认配音')
    }
    if (!bound) return
    const model = catalog.models.find((m) => m.id === job.recipe.model)
    if (
      bound.on !== backend ||
      bound.plugin !== declared?.plugin ||
      bound.machine !== declared.machine ||
      declared.machineOffline ||
      bound.cloud !== !!catalog.cloud ||
      !equal(asked.recipe, job.recipe) ||
      job.recipe.count !== 1 ||
      job.skip ||
      this.#billed(backend) ||
      !model ||
      model.unfit !== undefined ||
      model.lacking?.length ||
      !canMake(catalog, model.id, job.recipe.output) ||
      rateOf(model) ||
      (bound.cost?.amount && !charges(catalog, model.id))
    )
      throw new RunFailure('生成位置、模型或计价方式已变，需重新确认制作计划')
  }

  /** Where `asked` runs, once that is ready, with the job as it is sent there. */
  async #placed(asked: Job, signal: AbortSignal, handed: boolean): Promise<{ on: Ready; job: Job }> {
    const on = await this.#started(signal, asked.recipe, asked.account, handed)
    const job = { ...asked, recipe: this.currentRecipe(asked.recipe) }
    this.#checkBound(asked, job, on)
    // Here too, as a run asked for while the backends started, or kept over a restart, was never refused before it was
    // queued (`blocked`). One handed over was sent already: what it made is fetched, whatever its recipe.
    const refused = handed ? null : (this.#unfitOn(on.backend, on.catalog, job.recipe) ?? this.#inputIssue(on.catalog, job))
    if (refused) throw new Error(refused)
    return { on, job }
  }

  /** One engine call of an edit step, with its pictures as files in a folder of its own. */
  async #draw(
    recipe: Recipe,
    account: Account | undefined,
    codec: Codec,
    init: Bitmap,
    mask: Bitmap | null,
    o: EngineAsk,
    seeded: boolean,
    signal: AbortSignal,
    progress: (progress: Progress) => void,
    pay: Paying | undefined,
  ): Promise<Redrawn> {
    const ready = await this.#started(signal, recipe, account?.id)
    const { backend, catalog, calls } = ready
    const blocker = redrawBlocker(catalog, this.#now('model', recipe.model), !!mask)
    if (blocker) throw new Error(blocker)
    const dir = await this.#folder(backend, 'edit')
    try {
      // A control the backend has no adapter for is left out: the call draws as well as it can without it.
      const adapter = o.control && catalog.controls.find((c) => c.kinds.includes(o.control?.kind ?? ''))?.id
      const request = editRequest(recipe, o, init, !!mask, dir, adapter)
      await writeFile(join(dir, 'init.png'), await codec.encode(init))
      if (mask) await writeFile(join(dir, 'mask.png'), await codec.encode(mask))
      await mkdir(request.dir)
      let handed: JobState | undefined
      const made = await this.#request(
        ready,
        request,
        {
          signal,
          ...(account ? { account } : {}),
          // On a machine an edit step runs again after a restart rather than being picked up: nothing is kept but what lets
          // its files go once they are read, and the request is cancelled as the kernel stops.
          submitted: (state) => void (handed = state),
          progress,
        },
        pay,
      )
      const picture = made.outputs.find((output) => output.kind === 'image')
      if (!picture) throw new Error('引擎没有返回图片')
      const bitmap = await codec.read(picture.file)
      if (handed !== undefined) await calls.taken?.(backend, handed)
      return {
        bitmap,
        ...(seeded ? { seed: made.seed ?? o.seed ?? 0 } : {}),
        ...(made.cost ? { cost: made.cost } : {}),
        ...(made.note ? { note: made.note } : {}),
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

  /**
   * One request to `backend`, counted towards a repair when an agent wrote its plugin. A request cancelled, refused for
   * its content, short of money or of a connection, or sent too often says nothing about the definition, so it counts
   * neither way. What the platform said is kept with the plugin's credentials masked: the page shows it, and a repair
   * hands it to the agent's model. One to a platform, which may cost money, is followed by what `pay` gives for it.
   */
  async #request(
    ready: Ready,
    request: GenerateRequest,
    call: Omit<Call, 'credentials' | 'paid'>,
    pay?: (...asked: Parameters<Paying>) => PaidCall | undefined | ReturnType<Paying>,
    verify?: () => void,
  ): Promise<Made> {
    const { backend, catalog, credentials } = ready
    const declared = this.#declared.find((d) => d.id === backend)
    const record = declared?.generated ? this.#health?.record.bind(this.#health, declared.plugin, declared.version) : undefined
    // A check that cannot be made leaves the request without a price, which the budget is told of.
    const price: Price = () =>
      this.#checkPlan(ready, request).then(
        ({ cost }) => cost,
        () => undefined,
      )
    const paid = catalog.cloud && declared ? await pay?.(platform(declared, catalog), request, price) : undefined
    if (paid && 'made' in paid) return paid.made
    const state = paid?.state ?? call.state
    // One picked up again was sent already. A remote machine's catalog does not say so here: its own kernel does this.
    const plain = state === undefined && this.#plainInputs(backend, request.model)
    const sent = plain ? await withPlainInputs(request) : request
    const compute = targetOf(runCompute.getStore())
    // A plugin can restart or a model move while the run waits. Resuming never orders another job.
    if (compute && state === undefined) {
      const current = this.#catalogs.get(backend)
      const at = this.#declared.find((d) => d.id === backend)
      if (!current || !matchesCompute(declared, compute, catalog.cloud) || !matchesCompute(at, compute, current.cloud)) {
        const error = computeRefusal(compute)
        throw paid ? paid.failed(error, error) : error
      }
    }
    try {
      const made = await this.#calls.generate(
        backend,
        sent,
        {
          ...call,
          credentials,
          ...(state === undefined ? {} : { state }),
          ...(paid ? { paid, submitted: paid.submitted } : {}),
        },
        verify,
      )
      if (paid && made.cost?.amount === 0 && !made.outputs.length) paid.ended()
      else if (paid && !made.outputs.length)
        throw new PluginError(MESSAGES.nothing, declared?.plugin ?? '', 'engine_error', [], undefined, {
          empty: 'done',
          ...(made.cost ? { cost: made.cost } : {}),
        })
      record?.()
      const valid = validOutputs(made, request.dir)
      return paid?.finished ? await paid.finished(valid) : valid
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (record && !call.signal.aborted && !outsideDefinition(message)) record(masked(message, Object.values(credentials)))
      const shown = this.#shownFailure(error, message, declared)
      throw paid ? paid.failed(shown, error) : shown
    }
  }

  #plainInputs(backend: string, model: string): boolean {
    const catalog = this.#catalogs.get(backend)
    return catalog?.models.find((m) => m.id === model)?.plainInputs ?? !!catalog?.plainInputs
  }

  /** `error` of a request to `declared`, saying `message`, as its run's failure shows on the canvas. */
  #shownFailure(error: unknown, message: string, declared: DeclaredBackend | undefined): unknown {
    // Away from where the key is: the page links the place it names.
    if (refusedKey(message)) return new Error(`${message}：在「引擎与平台」中检查`, { cause: error })
    // Which platform did not answer, as a run on one of several platforms may be on any of them.
    if (stalled(message) && declared) return new Error(message.replace(/^平台/, `「${declared.name}」`), { cause: error })
    return error
  }

  /** Tells of a change, as the owner sees it; every other person's page gets theirs (`personal.ts`). */
  #emit(): void {
    this.#changed(this.info(OWNER, true))
  }
}

/** A key check under way in `#checking`, by account, backend and the fingerprint of the key. */
const checkingKey = (account: string, backend: string, of: string) => `${account}\n${backend}\n${of}`

/** The platform `declared` offers, as what it is sent is kept with. */
const platform = ({ id, plugin, name }: DeclaredBackend, { jobsUrl }: BackendCatalog): Platform => ({
  backend: id,
  plugin,
  platform: name,
  ...(jobsUrl ? { page: jobsUrl } : {}),
})

/** Tells sets of credentials apart without keeping them: a key check holds on to this, not to the key. */
const fingerprint = (values: Credentials): string =>
  createHash('sha256')
    .update(JSON.stringify(Object.entries(values).sort(([a], [b]) => a.localeCompare(b))))
    .digest('hex')
