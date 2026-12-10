/**
 * How the backends stand for running a model: an engine of this machine by its builds and its plugin's Python
 * environments, a platform by its key and whether the last check of that key reached it. The model picker, the model
 * library and the engine cards read them from here, so a model reads the same wherever it is shown, and so does the
 * model a new picture starts from. A blocked state is one of the app's set (the renderer's `BLOCKED` words), with a
 * clause of why.
 */
import type { LibraryItem } from '@picreation/plugin-api'
import type { BackendInfo, BackendSummary, EnvInfo } from './api'
import { defaultRecipe, placeOf, placesOf, runnableModels, type Recipe } from './image'

/** Where a backend that runs on this machine stands, as its card's pill says it. */
export type EngineState = 'ready' | 'installing' | 'absent' | 'empty' | 'unset' | 'failed' | 'starting'

/** The builds of its engine a backend offers to install, as its library lists them. */
export const engineBuilds = (b: Pick<BackendSummary, 'library'>): LibraryItem[] => b.library?.items.filter((i) => i.kind === 'engine') ?? []

/**
 * An engine build downloading or a Python environment of its plugin being built is an install whatever else holds,
 * since its card then shows the progress. A backend that offers builds and has none on disk, or could not list any,
 * or lacks an environment, is not installed, which is no failure. One with no library and no environment, such as a
 * WebUI of the user's own that is not running, is not connected. What the app installed and does not run has failed,
 * unless the backend says a model is all it lacks: one that lists none because it did not start has failed.
 */
export function engineState(
  b: Pick<BackendSummary, 'ready' | 'starting' | 'library' | 'noModels'>,
  envs: readonly Pick<EnvInfo, 'state'>[] = [],
): EngineState {
  const builds = engineBuilds(b)
  if (builds.some((i) => i.state === 'downloading') || envs.some((e) => e.state === 'installing')) return 'installing'
  if (b.ready) return 'ready'
  if (b.starting) return 'starting'
  if (builds.every((i) => i.state === 'available') && (builds.length > 0 || b.library?.problem !== undefined)) return 'absent'
  if (envs.some((e) => e.state === 'absent')) return 'absent'
  if (b.library === undefined && envs.length === 0) return 'unset'
  return b.noModels && !builds.some((i) => i.state === 'failed') ? 'empty' : 'failed'
}

/**
 * Whether an engine in `state` is on disk, as the model library counts it: one being installed runs nothing yet, and
 * one with nothing of its own to install, such as a WebUI of the user's own that is not running, is not there either.
 */
const installed = (state: EngineState): boolean => state !== 'absent' && state !== 'unset' && state !== 'installing'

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
 * does not offer it, which choosing another fixes. `plugin` is the one whose engine or key it is.
 */
export interface Blocker {
  state: 'uninstalled' | 'stopped' | 'key' | 'elsewhere'
  why: string
  plugin?: string
}

/** Why platform `b` wants a key before it runs anything: it has none, or the platform refused it; undefined otherwise. */
export function keyReason(b: Pick<BackendSummary, 'name' | 'missing' | 'key'>): string | undefined {
  const key = platformState(b)
  return key === 'none' ? `「${b.name}」未填写密钥` : key === 'invalid' ? `「${b.name}」的密钥无效` : undefined
}

/**
 * Why `model` cannot run on `backend` now, or null when it can; `envs` are the Python environments of this machine's
 * plugins. A key the platform lacks or refused blocks it, since a run there would fail. A platform the last check did
 * not reach does not (`unreached`): the kernel asks only once a session, and the network may be back, so a run tries.
 * An engine of this machine that is not ready is 未安装 until it is `installed`, and 未启动 after. One on a remote
 * machine was set up there, so it is only not running.
 */
export function placeBlocker(
  info: BackendInfo,
  envs: readonly Pick<EnvInfo, 'plugin' | 'state'>[],
  model: string,
  backend: string,
): Blocker | null {
  const b = info.backends.find((x) => x.id === backend)
  if (!b) return { state: 'elsewhere', why: `找不到「${backend}」：在「运行于」中换一个` }
  const { plugin } = b
  const key = keyReason(b)
  if (key) return { state: 'key', why: key, plugin }
  if (!b.ready) {
    const state =
      b.machine === undefined
        ? engineState(
            b,
            envs.filter((e) => e.plugin === plugin),
          )
        : 'failed'
    if (!installed(state)) {
      return { state: 'uninstalled', why: state === 'installing' ? `「${b.name}」正在安装` : `需要「${b.name}」`, plugin }
    }
    return { state: 'stopped', why: `「${b.name}」${state === 'starting' ? '正在启动' : '没有运行'}`, plugin }
  }
  if (!info.models.some((m) => m.id === model && m.backend === backend)) {
    return { state: 'elsewhere', why: `「${b.name}」没有这个模型：在「运行于」中换一个` }
  }
  return null
}

/** Why `model` cannot run where it runs or, not settled yet, on any backend that offers it; null when one can. */
export function placesBlocker(info: BackendInfo, envs: readonly Pick<EnvInfo, 'plugin' | 'state'>[], model: string): Blocker | null {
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

/**
 * Why a run of `model` may not reach its platform: where it runs or, not settled yet, every backend that offers it
 * was not reached by the last check; undefined while one may answer.
 */
export function modelUnreached(info: BackendInfo, model: string): string | undefined {
  const at = placeOf(info, model)
  const whys = (at === undefined ? placesOf(info, model) : [at]).map((p) => unreached(info, p))
  return whys.length && whys.every(Boolean) ? whys[0] : undefined
}

/**
 * The recipe a new picture starts from: `defaultRecipe` over only the models that can run now, so the user's default
 * gives way to one that can, and the model is empty when none can rather than one that would fail or a stand-in's.
 * Of those, one whose platform the last check reached comes before one it did not, which a run still tries. While
 * the backends are starting none is known to run yet, and the default stays, as the run waits for its backend.
 */
export function newPictureRecipe(settings: Parameters<typeof defaultRecipe>[0], info: BackendInfo, prompt = ''): Recipe {
  const runnable = runnableModels(info)
  const models = [...runnable.filter((m) => !modelUnreached(info, m.id)), ...runnable.filter((m) => modelUnreached(info, m.id))]
  const model = info.starting || models.some((m) => m.id === settings.model) ? settings.model : ''
  return defaultRecipe({ ...settings, model }, { ...info, models }, prompt)
}
