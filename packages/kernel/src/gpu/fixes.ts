/**
 * What the user can do about a run that ran out of video memory, each a click that changes one thing and runs again,
 * cheapest first: free what another of our runtimes holds, take the backend's own fixes (such as a mode that needs
 * less memory), draw smaller, make the video shorter. The kernel keeps the actions and a page sees only their labels,
 * so neither a page nor an imported project can have a setting changed this way. Other programs that hold memory are
 * named with the failure, since only the user can close them.
 */
import type { Limits, PluginFix } from '@picreation/plugin-api'
import type { Runner } from '../backend'
import { PluginError } from '../pluginHost'
import { PluginGone, RunFailure } from '../runs'
import type { GpuState, PluginSetting } from '../shared/api'
import { gb } from '../shared/gpu'
import type { Recipe } from '../shared/image'

/** Less than this freed would not make a run fit that did not. */
const FREEABLE = 512 * 2 ** 20
/** Another program is named once it holds this much. */
const NAMED = 2 ** 30
/** Without sizes of its model's own, a smaller picture has about this share of the area, on the latent grid. */
const SMALLER_AREA = 0.7
const GRID = 64
/** Smaller than this, the models drawn locally make little worth having. */
const MIN_SIDE = 512
/** Without lengths of its model's own, a shorter video lasts this share of the length. */
const SHORTER = 0.6
/** Sizes within this share of each other's aspect ratio count as the same shape, as a model's are rounded to its grid. */
const SAME_SHAPE = 0.03

type FixAction =
  | { kind: 'free'; plugin: string }
  | { kind: 'setting'; plugin: string; setting: string; value: string }
  | { kind: 'recipe'; recipe: Partial<Pick<Recipe, 'width' | 'height' | 'duration'>> }
  /** A run on a remote machine that lacks its model: the machine downloads it (`machines/models.ts`), `size` bytes. */
  | { kind: 'machineDownload'; machine: string; model: string; size: number }
  /** A run refused at a remote machine's cap: the page opens the machine's card, where the person changes it. */
  | { kind: 'machineCard'; machine: string }
  /** What only the person can do, in their browser at `url`, such as accepting a service's terms: the page opens it. */
  | { kind: 'link'; url: string }

export interface Fix {
  label: string
  action: FixAction
}

/** A run's failure as the plugin that ran it reported it. */
export interface Failure {
  message: string
  code: string
  plugin: string
  fixes: PluginFix[]
}

/** What the fixes are made from: the recipe the run had, its model's limits, its plugin's settings and the GPU. */
export interface FixContext {
  /** Left out for an edit step, whose size and length are its input's. */
  recipe?: Recipe
  limits?: Limits
  settings: PluginSetting[]
  gpu?: GpuState
}

/** The message to show for `failure`, and the fixes for it in the order they are offered. */
export function fixesFor(failure: Failure, context: FixContext): { message: string; fixes: Fix[] } {
  const own = failure.fixes.flatMap((f) => pluginFix(f, failure.plugin, context.settings))
  if (failure.code !== 'out_of_memory' && failure.code !== 'memory_taken') return { message: failure.message, fixes: own }
  const { limits, gpu } = context
  // What does not start in the memory that is free does not start for a smaller picture either.
  const recipe = failure.code === 'memory_taken' ? undefined : context.recipe
  const free = (gpu?.holders ?? [])
    .filter((h) => h.plugin !== failure.plugin && h.bytes >= FREEABLE)
    .map((h): Fix => ({ label: `释放「${h.name}」占用的 ${gb(h.bytes)} 并重试`, action: { kind: 'free', plugin: h.plugin } }))
  const size = recipe && smallerSize(recipe, limits)
  const duration = recipe?.output === 'video' ? shorterDuration(recipe.duration, limits) : undefined
  const fixes = [
    ...free,
    ...own,
    ...(size ? [{ label: `改为 ${size.width}×${size.height} 后重试`, action: { kind: 'recipe', recipe: size } } satisfies Fix] : []),
    ...(duration ? [{ label: `缩短到 ${duration} 秒后重试`, action: { kind: 'recipe', recipe: { duration } } } satisfies Fix] : []),
  ]
  const others = (gpu?.others ?? []).filter((o) => o.bytes !== undefined && o.bytes >= NAMED)
  if (!others.length) return { message: failure.message, fixes }
  const held = others.reduce((sum, o) => sum + (o.bytes ?? 0), 0)
  const names = others.map((o) => o.name).join('、')
  return { message: `${failure.message}；其他程序占用 ${gb(held)}：${names}`, fixes }
}

/** `error`, with which a plugin said why its run failed, as the run's failure: its message and the fixes for it. */
export function runFailure(error: PluginError, context: FixContext): RunFailure {
  const { message, fixes } = fixesFor(error, context)
  return new RunFailure(message, { fixes, code: error.code, detail: error.detail })
}

/** A fix the plugin offers, kept only when it sets one of its own `choice` settings to another of its options. */
function pluginFix(fix: PluginFix, plugin: string, settings: PluginSetting[]): Fix[] {
  const setting = settings.find((s) => s.plugin === plugin && s.key === fix.setting && s.type === 'choice')
  const label = fix.label.trim()
  if (!setting || !label || setting.value === fix.value || !setting.options?.some((o) => o.value === fix.value)) return []
  return [{ label, action: { kind: 'setting', plugin, setting: fix.setting, value: fix.value } }]
}

/**
 * The next smaller size of the same shape: among the model's own sizes when it has them, else about 70 % of the area
 * on the 64-pixel grid, as long as no side gets shorter than 512.
 */
function smallerSize({ width, height }: Recipe, limits: Limits | undefined): { width: number; height: number } | undefined {
  const area = width * height
  const shape = width / height
  if (limits?.sizes?.length)
    return limits.sizes
      .filter((s) => s.width * s.height < area && Math.abs(s.width / s.height - shape) <= SAME_SHAPE * shape)
      .sort((a, b) => b.width * b.height - a.width * a.height)
      .at(0)
  const scale = Math.sqrt(SMALLER_AREA)
  const snap = (side: number) => Math.round((side * scale) / GRID) * GRID
  const size = { width: snap(width), height: snap(height) }
  return Math.min(size.width, size.height) >= MIN_SIDE ? size : undefined
}

const onThisMachine = (place: ReturnType<GpuRunDeps['model']>) => place?.cloud === false && place.machine === undefined

/** The next shorter length: the longest of the model's own below `duration`, else 60 % of it in whole seconds. */
function shorterDuration(duration: number, limits: Limits | undefined): number | undefined {
  if (limits?.durations?.length) {
    const below = limits.durations.filter((d) => d < duration)
    return below.length ? Math.max(...below) : undefined
  }
  const shorter = Math.round(duration * SHORTER)
  return shorter >= 1 && shorter < duration ? shorter : undefined
}

export interface GpuRunDeps {
  /**
   * Whether `model` runs at a provider or on a remote machine (by id) where `account` runs it, and the limits its catalog
   * gives it; undefined when no backend offers it.
   */
  model(model: string, account: string | undefined): { cloud: boolean; machine?: string; limits?: Limits } | undefined
  /** The settings `plugin` declares, with what the user set. */
  settings(plugin: string): PluginSetting[]
  /** Who holds the GPU's memory, as last looked. */
  gpu(): GpuState
}

/**
 * `runner` with the GPU in view: a run on this machine reports the memory in use on the GPU with its progress, one on a
 * remote machine which machine it is on, and a run whose plugin failed with a code fails with the fixes for it.
 */
export function gpuRunner(runner: Runner, deps: GpuRunDeps): Runner {
  return {
    ...(runner.cancelMachine && { cancelMachine: runner.cancelMachine.bind(runner) }),
    generate: async (job, hooks) => {
      // A receipt follows the worker that owns it, not the model's current default location.
      const original = hooks.from?.machine
      const place: ReturnType<GpuRunDeps['model']> = original
        ? { cloud: false, machine: original.id }
        : deps.model(job.recipe.model, job.account)
      const machine = place?.machine
      const local = onThisMachine(place)
      const progress: typeof hooks.progress = (p) => {
        if (machine !== undefined) return hooks.progress({ ...p, machine })
        const device = local ? deps.gpu().devices[0] : undefined
        const used = device?.usedBytes
        hooks.progress(device && used !== undefined ? { ...p, vram: { usedBytes: used, totalBytes: device.totalBytes } } : p)
      }
      try {
        await runner.generate(job, { ...hooks, progress })
      } catch (error) {
        // Its process went, which no setting mends; why is for the card to know.
        if (error instanceof PluginGone && error.code) throw new RunFailure(error.message, { code: error.code })
        if (!(error instanceof PluginError)) throw error
        // An engine still starting as the run began has listed its models since.
        const now = original ? place : (deps.model(job.recipe.model, job.account) ?? place)
        const limits = now?.limits
        throw runFailure(error, {
          recipe: job.recipe,
          ...(limits ? { limits } : {}),
          settings: deps.settings(error.plugin),
          ...(onThisMachine(now) ? { gpu: deps.gpu() } : {}),
        })
      }
    },
  }
}
