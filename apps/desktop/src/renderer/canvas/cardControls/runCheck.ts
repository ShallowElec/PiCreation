import type { Cost } from '@picreation/plugin-api'
import { leftOf, type RunState } from '@picreation/kernel/shared/api'
import { money, type Freshness, type Provenance, type Recipe } from '@picreation/kernel/shared/image'
import { readiness } from '@picreation/kernel/shared/readiness'
import { stepsToRun } from '@picreation/kernel/shared/steps'
import type { ModelPick } from '../../actions'
import { pictureInputIssue } from '../../actions/image'
import { lostJob, ordersAgain, quietSample, useStore, type Store } from '../../store'
import { BLOCKED, blockedTip, ORDERS_AGAIN } from '../../ui/labels'
import { pressCost, useCheck, useStepsCost, type useNewCost } from '../hooks/useCheck'
import { useDrawn } from '../prices'
import type { PlaceBlocker } from '../ModelPicker'
import { aboutSeconds, amounts, runLabel, useServerRate, waitLabel, waitTip, type Estimated, type RunCost } from '../RecipeBar'
import { remadeLinks } from '../stepState'
import { awayStop, placeStop, unsupported } from './run'

/**
 * What a run button shows, for the room it takes: its word, or 选择运行位置 in its place (`blockedText`); the estimate after
 * it, which a tight row without room for it hides; and a badge beside it, such as 缺 N 项, 无法生成 or the state that
 * keeps the run from going.
 */
export interface RunText {
  word: string
  estimate: string | null
  /** `estimate` is money, or that nobody knows how much, which a card says wherever it has room (`ControlRow`). */
  price?: true
  timing?: string
  badge?: string
}

/** Formats declared costs, with 价格未知 beside them for what they leave out; explicit zero prices alone read as 免费. */
function costText(costs: readonly Cost[], unknown: boolean): string {
  const priced = costs.filter((c) => c.amount !== 0)
  return amounts(priced, unknown) || '免费'
}

/** The estimate on the run button: what a run costs where it is priced, 价格未知 for what is unpriced and not free, else time. */
export function estimateText(e: Estimated | null, unknownCost = false): string | null {
  if (e?.costs.length || unknownCost) return costText(e?.costs ?? [], unknownCost)
  return e?.seconds === undefined ? null : aboutSeconds(e.seconds)
}

/** That what `estimateText` says is a price, not a time or 免费. */
const priced = (e: Estimated | null, unknownCost = false) =>
  unknownCost || e?.costs.some((c) => c.amount !== 0) ? { price: true as const } : {}

/** An edit step might be priced even when the local generation is free. Its price isn't a measured time. */
const timed = (e: Estimated | null) => (e?.timing && !e.unpriced && !e.costs.length ? { timing: e.timing } : {})

/**
 * The estimate as the run button's tip says it after its word, time and cost both where known, with the `rate` of the
 * server's GPU for a member: a tight row hides the estimate on the button, and the tip is where the card still tells it.
 */
export function estimateTip(e: Estimated | null, unknownCost: boolean, rate: Cost | null): string {
  const parts = [
    ...(e?.seconds === undefined ? [] : [`${aboutSeconds(e.seconds)}${e.timing ? `（生成：${e.timing}）` : ''}`]),
    ...(e?.costs.length || unknownCost ? [costText(e?.costs ?? [], unknownCost)] : []),
    ...(e && rate ? [`${money(rate)}/显卡小时`] : []),
  ]
  return parts.length ? `，预计${parts.join('，')}` : ''
}

/**
 * What a run button whose word is `word` shows while `stop` keeps its run from going: a state, as 未安装 or 需密钥, is
 * a badge beside the word, which stays the verb the button is pressed for; 选择运行位置, which says what the press does,
 * takes the word's place.
 */
const blockedText = (word: string, stop: PlaceBlocker): RunText =>
  stop.fix === 'choose' ? { word: stop.label, estimate: null } : { word, estimate: null, badge: stop.label }

/** Short single-label text for an input blocker on a run button, keeping the full reason in its tip and toast. */
export function inputShortLabel(issue: string): string {
  const missing = /^请添加(.+)$/.exec(issue) ?? /^需要 \d+ 张(.+)$/.exec(issue)
  return missing?.[1] ? `缺${missing[1]}` : '检查输入'
}

/**
 * The files and plugins `recipe` lacks to run here (`readiness`), with the fill that takes those offered; null for none,
 * for no recipe, as an imported picture has, and on the sample board until a card of it is run (`quietSample`).
 */
export function useLacks(store: Store, recipe: Recipe | null, made: Provenance | undefined) {
  const backend = useStore(store, (s) => s.backend)
  const library = useStore(store, (s) => s.models.models)
  const plugins = useStore(store, (s) => s.plugins.plugins)
  const quiet = useStore(store, quietSample)
  const ready = recipe && !quiet && readiness(recipe, backend, library, plugins, made)
  return ready && 'needs' in ready ? ready : null
}

/**
 * What `pictures` lack to run here (`readiness`), each with its needs, and the fill of each that has one, as the recipe
 * change that takes it; none on the sample board until a card of it is run (`quietSample`). The reads draw the caller
 * again as the models, plugins or backend change.
 */
export function useLacking(store: Store, pictures: { id: string; recipe: Recipe; made: Provenance | undefined }[]) {
  const backend = useStore(store, (s) => s.backend)
  const library = useStore(store, (s) => s.models.models)
  const plugins = useStore(store, (s) => s.plugins.plugins)
  const quiet = useStore(store, quietSample)
  const lacking = (quiet ? [] : pictures).flatMap((p) => {
    const ready = readiness(p.recipe, backend, library, plugins, p.made)
    return ready && 'needs' in ready ? [{ ...p, ...ready }] : []
  })
  const fills = lacking.flatMap(({ id, recipe, fill }) => (fill ? [{ id, recipe: { ...recipe, ...fill } }] : []))
  return { lacking, fills }
}

/**
 * What keeps picture `id`'s recipe from running, else what running it takes and costs with its own model and `others`:
 * where it runs, the files and plugins it lacks, or a backend's refusal, as 「无法生成：why」. Its readiness is worked
 * out here and its run checked with the backends, so only what is mounted for the selection reads them. That it has no
 * words yet keeps back no price: its run button asks for them (`runOrFix`), and Enter in their field runs it at once.
 */
export function useRunCheck(store: Store, id: string, recipe: Recipe, made: Provenance | undefined, others: ModelPick[]) {
  const doc = useStore(store, (s) => s.doc)
  const backend = useStore(store, (s) => s.backend)
  const check = useCheck(store, id, others)
  const steps = useStepsCost(store, id)
  const plugins = useStore(store, (s) => s.plugins)
  const envs = useStore(store, (s) => s.envs)
  const principal = useStore(store, (s) => s.principal)
  const placed = placeStop({ backend, plugins, envs, principal }, recipe)
  const lacks = useLacks(store, recipe, made)
  // The sample board's cards say nothing of what they lack until one is run, the backend's refusal included.
  const quiet = useStore(store, quietSample)
  const needs = placed ? null : lacks
  const blocked = placed ?? (needs ? null : unsupported(backend, recipe))
  const input = quiet ? null : pictureInputIssue(doc, id, recipe, backend)
  const answers = input || quiet ? null : check
  const refused = answers?.find((c) => !c.unavailable && !c.result.ok)
  const unasked = answers?.find((c) => c.unavailable)
  const refusal = refused
    ? { label: '无法生成', tip: `无法生成：${refused.result.reason || '引擎不支持当前参数，请检查模型设置。'}` }
    : unasked
      ? // A run asked for meanwhile waits for the engine, so the button stays one to press.
        backend.starting
        ? { label: BLOCKED.stopped, tip: blockedTip('stopped', '正在启动引擎') }
        : {
            label: '未能预检',
            tip: unasked.result.reason ? `未能预检：${unasked.result.reason}` : '未能完成生成前检查，请检查引擎或平台连接。仍可尝试生成。',
          }
      : undefined
  // Until the backends answer there is no estimate at all: a part of one, the cost a place is known to charge without
  // the time its check tells, would read as the whole.
  const left = useStore(store, (s) => leftOf(s.runs.get(id), recipe.count))
  // A run makes the picture and then runs its edit steps that are on, up to the first that cannot run, so it takes and
  // costs both, and says neither until both are known.
  const answered = blocked || needs || input || refusal || !steps ? null : pressCost(recipe, left, others, check, steps, backend)
  const estimated: RunCost | null = answered && {
    ...answered,
    ...(answered.seconds === undefined ? {} : { seconds: answered.seconds + (steps?.seconds ?? 0) }),
    said: { [id]: answered.said },
  }
  const rate = useServerRate(store, [recipe.model, ...others.map((o) => o.model)])
  // Whatever keeps the recipe from running now, a job lost is at its platform already, and waiting for it costs nothing.
  const lost = useStore(store, (s) => lostJob(s, id))
  useDrawn(store, lost ? null : estimated?.said)
  if (lost) {
    return { lost, blocked: awayStop(lost), needs: null, input: null, refusal: undefined, estimated: null, unknownCost: false, rate: null }
  }
  return { lost, blocked, needs, input, refusal, estimated, unknownCost: !!estimated?.unpriced, rate, stop: steps?.stop }
}

/** What RunGo's button says of picture `id`, and what it goes by: its word, its estimate and what keeps it from running. */
export function useRunGo(
  store: Store,
  id: string,
  recipe: Recipe,
  made: Provenance | undefined,
  run: RunState | undefined,
  freshness: Freshness,
  others: ModelPick[],
) {
  const check = useRunCheck(store, id, recipe, made, others)
  const { lost, blocked, needs, input, refusal, estimated, unknownCost, rate } = check
  const label = lost ? waitLabel(lost) : runLabel(run, freshness, recipe)
  const estimate = estimateText(estimated, unknownCost)
  const inputLabel = !blocked && !needs && input ? inputShortLabel(input) : null
  const badge = needs ? `缺 ${needs.needs.length} 项` : refusal?.label
  const text: RunText = blocked
    ? blockedText(label, blocked)
    : inputLabel
      ? { word: inputLabel, estimate: null }
      : { word: label, estimate, ...priced(estimated, unknownCost), ...timed(estimated), ...(badge && { badge }) }
  const again = useStore(store, (s) => ordersAgain(s, run)) && run?.kind === 'generate'
  const left = leftOf(run, recipe.count)
  const rest = left < recipe.count && `只生成剩余的 ${left} ${recipe.output === 'image' ? '张' : '段'}`
  const steps = useStore(store, (s) => stepsToRun(remadeLinks(s.doc, id)).length)
  const does = [rest, steps > 0 && `包含 ${steps} 个编辑步骤`, again && ORDERS_AGAIN].filter(Boolean).join('，')
  const about = lost ? `：${waitTip(lost)}` : `${does && `：${does}`}${estimateTip(estimated, unknownCost, rate)}`
  return { ...check, label, about, estimate, inputLabel, text }
}

/** What DraftGo's button shows: 生成 with what the picture takes and costs, or what fixes `blocked`. */
export function draftText(cost: ReturnType<typeof useNewCost>, blocked: PlaceBlocker | null, issue?: string | null): RunText {
  if (blocked) return blockedText('生成', blocked)
  if (issue) return { word: inputShortLabel(issue), estimate: null }
  return { word: '生成', estimate: estimateText(cost, cost?.unpriced), ...priced(cost, !!cost?.unpriced), ...timed(cost) }
}
