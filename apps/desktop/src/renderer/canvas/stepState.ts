/**
 * How a picture's edit steps stand, in the words and tones every place that shows them uses: the row of states, the
 * page's panel, and a run's progress on the card and in the inspector.
 */
import type { Contribution, RunKind, RunState } from '@picreation/kernel/shared/api'
import { currentResult, type ImageParams } from '@picreation/kernel/shared/image'
import { isChanged, staleSteps, stepsOf, type Link, type StepCause, type StepCheck } from '@picreation/kernel/shared/steps'
import type { State } from '../store'
import { BLOCKED, stateTip } from '../ui/labels'

/** What a step of `kind` is called: as `kinds` name it, or, with its plugin gone and the name with it, that it is. */
export const stepName = (kinds: ReadonlyMap<string, Contribution<'editSteps'>>, kind: string): string =>
  kinds.get(kind)?.data.name ?? '缺少插件'

/**
 * What a step's state badge says of step `link`, its tone and its tip: how far `running`, the run on it, has got, why
 * it cannot run (`check`), that the run failed on it (`failed`), that the run under way comes to it later (`queued`),
 * or else its state; null for a current one. What it lacks reads neutral until a run was tried and stopped on it, as a
 * new step lacks it before anyone did anything wrong; a refusal or a fault reads as an error at once.
 */
export function stepBadge(
  link: Link,
  check: Pick<StepCheck, 'blocker' | 'cause'> | undefined,
  running?: RunState,
  failed?: string,
  queued?: boolean,
): { text: string; tone: 'neutral' | 'warn' | 'danger'; tip?: string } | null {
  if (link.step.on && running) return { text: `${Math.round(running.state === 'running' ? running.progress * 100 : 0)}%`, tone: 'neutral' }
  if (!link.step.on) return { text: '已停用', tone: 'neutral' }
  const failure = failed === undefined ? null : { text: '失败', tone: 'danger' as const, tip: stateTip('失败', failed) }
  // A step current now that the run comes to is out of date by then, as the run makes the picture it reads anew; one run
  // again for another result fails with the one it has still current.
  if (link.fresh && !queued) return failure
  const blocked = blockerWords(check)
  // An engine that stopped under a run is starting again meanwhile; that the run failed is what there is to know.
  if (blocked && !(check?.cause === 'starting' && failure))
    return { text: blocked.word, tone: failingCause(check) || failure ? 'danger' : 'neutral', tip: blocked.tip }
  if (failure) return failure
  if (queued) return { text: '排队中', tone: 'neutral' }
  const word = stepWord(link)
  const why = WHY_STALE[word]
  return { text: word, tone: link.output ? 'warn' : 'neutral', ...(why && { tip: stateTip(word, why) }) }
}

/** Why a step that ran is out of date, by its state's word. */
const WHY_STALE: Record<string, string | undefined> = {
  已改动: '内容或设置改过，还没重新运行',
  待更新: '前面的图片换过，还没重新运行',
}

/**
 * Whether a check's blocker is the step's own fault, which reads in the error colour at once: not a missing model, the
 * picture's to mend, nor a wait on a step before it or on what is starting.
 */
const failingCause = (check: Pick<StepCheck, 'cause'> | undefined): boolean => check?.cause === 'refused' || check?.cause === 'fault'

/** A step blocker's state word by its cause (`StepCheck.cause`); one it lacks, with no cause, is 待设置. */
const CAUSE_WORDS: Record<StepCause, string> = {
  refused: BLOCKED.unsupported,
  fault: '异常',
  missing: BLOCKED.uninstalled,
  waiting: '等待上一步',
  starting: BLOCKED.stopped,
}

/** Step check `check`'s blocker as a state word and its 「状态：原因」 tip. */
export function blockerWords(check: Pick<StepCheck, 'blocker' | 'cause'> | undefined): { word: string; tip: string } | undefined {
  if (!check?.blocker) return undefined
  const word = check.cause ? CAUSE_WORDS[check.cause] : BLOCKED.unset
  return { word, tip: stateTip(word, check.blocker) }
}

/**
 * Step `link`'s state in one word, the same on its card and in its panel: whether it is on, current, and ran before, and
 * whether its own settings changed since.
 */
const stepWord = (link: Link): string => {
  if (!link.step.on) return '已停用'
  if (link.fresh) return '已是最新'
  if (!link.output) return '未运行'
  return isChanged(link) ? '已改动' : '待更新'
}

/** A run under way. */
export type RunningState = Extract<RunState, { state: 'running' }>

export const isBusy = (run: RunState | undefined): boolean => run?.state === 'running' || run?.state === 'queued'

/**
 * The step picture's run `run` is on, by id. None while it waits or makes the picture, before it says it is on a step
 * (`RunState.step`).
 */
export const runningStep = (run: RunState | undefined): string | undefined => (run?.state === 'running' ? run.step?.id : undefined)

/**
 * Run `run` of a picture while it makes the picture's state `state`, a step by its id or null for the picture as made;
 * none while it waits or makes another state, so that each state shows only what itself is made into.
 */
export const runMaking = (run: RunState | undefined, state: string | null): RunningState | undefined =>
  run?.state === 'running' && (state === null ? makingFirst(run) : run.step?.id === state) ? run : undefined

/** Whether `run` is making its picture, which the picture's edit steps that are on come after (`Session.generate`). */
const makingFirst = (run: RunState | undefined): boolean => run?.state === 'running' && run.kind === 'generate' && !run.step

/**
 * The steps picture's run `run` comes to after the one it is on (`runningStep`), by id: the next out of date, as many
 * as are left of those it counts (`RunState.step`); while it makes the picture, every step that is on, as the new
 * picture puts them all out of date, or when it makes the same picture again (`same`, `remakesSame`), only those out
 * of date now, as the kernel runs no step on a picture it has run it on. None while it has not started.
 */
export function queuedSteps(links: Link[], run: RunState | undefined, same: boolean): ReadonlySet<string> {
  if (makingFirst(run)) return new Set(links.filter((l) => l.step.on && !(same && l.fresh)).map((l) => l.step.id))
  if (run?.state !== 'running' || !run.step) return new Set()
  const { id, index, count } = run.step
  const after = staleSteps(links.slice(links.findIndex((l) => l.step.id === id) + 1))
  return new Set(after.slice(0, count - index - 1).map((l) => l.step.id))
}

/** What a run of edit steps is on, as its progress says it in place of the engine's phase, and about how long it has left. */
export interface RunStep {
  text: string
  etaSeconds?: number
}

/**
 * The phases in which an engine does not get on with its step, as the plugin API documents them (`Progress.phase`);
 * one that waits its turn is `waiting`.
 */
const HOLDS = ['启动引擎', '加载模型', '连接中断，正在重连']

/**
 * What run `run` of a picture whose steps are `links` is on: the step's name, as `kinds` name it, or while its engine
 * does not get on with it, why (`HOLDS`), with its pass among those the run goes through when there are several, the
 * picture it made first counted as the first, 「局部重绘 2/3」, and as the time left, the engine's for this step and what
 * `checks` say the steps it comes to after take, a step they do not time adding nothing. Without the engine's time it
 * says none, as the rest is not the whole. While it makes the picture and steps come after, the engine's phase with its
 * pass, 「采样 1/3」, and the time of all of them, the steps up to the first that cannot run, where the run stops; those it
 * comes to are `queuedSteps`', by `same`. Undefined otherwise, as for a picture with no step on.
 */
export function runStepOf(
  links: Link[],
  run: RunState | undefined,
  kinds: ReadonlyMap<string, Contribution<'editSteps'>>,
  checks: ReadonlyMap<string, Pick<StepCheck, 'seconds' | 'blocker'>>,
  same: boolean,
): RunStep | undefined {
  const time = (ids: Iterable<string>) => [...ids].reduce((sum, id) => sum + (checks.get(id)?.seconds ?? 0), 0)
  if (run?.state === 'running' && makingFirst(run)) {
    const on = [...queuedSteps(links, run, same)]
    const stop = on.findIndex((id) => checks.get(id)?.blocker !== undefined)
    const after = stop < 0 ? on : on.slice(0, stop)
    if (!after.length) return undefined
    const text = `${run.phase ?? '生成中'} 1/${after.length + 1}`
    // Past the model's usual time the picture has none left of its own that is known, but the steps still have theirs.
    const left = run.etaSeconds ?? (run.overdue ? 0 : undefined)
    return left === undefined ? { text } : { text, etaSeconds: left + time(after) }
  }
  if (run?.state !== 'running' || !run.step) return undefined
  const link = links.find((l) => l.step.id === runningStep(run))
  if (!link) return undefined
  const name = stepName(kinds, link.step.kind)
  const { index, count, base } = run.step
  const [pass, passes] = base ? [index + 2, count + 1] : [index + 1, count]
  const doing = HOLDS.find((phase) => phase === run.phase) ?? name
  const text = passes > 1 ? `${doing} ${pass}/${passes}` : doing
  if (run.etaSeconds === undefined) return { text }
  return { text, etaSeconds: run.etaSeconds + time(queuedSteps(links, run, same)) }
}

/**
 * What a check of picture `p`'s steps reads besides the plugins, as one string that changes when any of it does: the
 * steps, the picture they start from, its recipe (the model that redraws, the description), which backends can run
 * what and where each model runs, which say who runs a step, what it costs and whether it can run yet, and which of
 * these and of the steps' own plugins are starting, so a check made meanwhile is made again once they are up. Not the
 * backend's downloads, which change often and none of that.
 */
export function stepChecksKey(p: ImageParams, { backend, plugins }: Pick<State, 'backend' | 'plugins'>): string {
  const backends = backend.backends.map((b) => [b.id, b.ready, !!b.starting || b.busy !== undefined, b.missing ?? null])
  const steps = stepsOf(p)
  const starting = plugins.plugins
    .filter((x) => (x.state === 'starting' || x.state === 'crashed') && steps.some((s) => s.kind.startsWith(`${x.id}:`)))
    .map((x) => x.id)
  return JSON.stringify([
    steps,
    currentResult(p)?.asset ?? null,
    p.recipe ?? null,
    backends,
    starting,
    backend.models.map((m) => m.id),
    backend.runsOn,
  ])
}

/** The last answer of each picture's step check, by the plugins' contributions it was made with, with its `stepChecksKey`. */
const answered = new WeakMap<object, Map<string, { key: string; checks: ReadonlyMap<string, StepCheck> }>>()
/** How many step checks have answered, so what is worked out from them at once knows to work it out again. */
let answers = 0

/** Keeps what the check of picture `id`'s steps as `key` says it is answered, with `plugins`, for `knownStepChecks`. */
export function noteStepChecks(plugins: object, id: string, key: string, checks: readonly StepCheck[]): void {
  const last = answered.get(plugins) ?? new Map<string, { key: string; checks: ReadonlyMap<string, StepCheck> }>()
  answered.set(plugins, last.set(id, { key, checks: new Map(checks.map((c) => [c.id, c])) }))
  answers++
}

/**
 * What the last check of picture `id`'s steps with `plugins` said, by step id, while it was of the picture as `key` says
 * it is now; undefined until one answers. For what is worked out at once, such as a wait in the queue.
 */
export function knownStepChecks(plugins: object, id: string, key: string): ReadonlyMap<string, StepCheck> | undefined {
  const last = answered.get(plugins)?.get(id)
  return last?.key === key ? last.checks : undefined
}

/** How many step checks have answered so far, which changes whenever `knownStepChecks` may say more. */
export const stepCheckAnswers = (): number => answers

/**
 * About how long the edit steps a run of `kind` that has not started comes to would take, as `checks` time them: after
 * making the picture, every step that is on, or those out of date now when it makes the same picture again (`same`), as
 * `queuedSteps` counts them; a run of steps alone, those out of date. Up to the first that cannot run, where the run
 * stops; a step they do not time adds nothing. Undefined when it comes to steps and no check of them has answered
 * (`knownStepChecks`), as their time is not known then rather than none.
 */
export function stepsSeconds(
  links: Link[],
  kind: RunKind,
  same: boolean,
  checks: ReadonlyMap<string, Pick<StepCheck, 'seconds' | 'blocker'>> | undefined,
): number | undefined {
  const ahead = kind === 'steps' ? staleSteps(links) : links.filter((l) => l.step.on && !(same && l.fresh))
  if (!ahead.length) return 0
  if (checks === undefined) return undefined
  let seconds = 0
  for (const { step } of ahead) {
    const check = checks.get(step.id)
    if (check?.blocker !== undefined) break
    seconds += check?.seconds ?? 0
  }
  return seconds
}
