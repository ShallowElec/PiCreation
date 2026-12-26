import { money, stepChain, type ImageParams } from '@picreation/kernel/shared/image'
import { staleSteps, stepsOf, type Link } from '@picreation/kernel/shared/steps'
import { Heart, Pencil } from '../../icons'
import { useEditSteps } from '../../registry'
import type { Store } from '../../store'
import { BLOCKED } from '../../ui/labels'
import { useStepChecks } from '../EditLayer'
import type { PlaceBlocker } from '../ModelPicker'
import { blockerWords } from '../stepState'

/**
 * What the title row says about picture `id` besides its name, each as its own badge: `stale` says why it is stale,
 * `lacks` how many files and plugins it lacks to run here, `unfit` why its model cannot make its recipe as it stands
 * (`unsupported`), and `held` that its server's owner has not approved its workflow, or declined it. While it runs (`busy`), neither its recipe nor its steps are said to be behind: the run is making them
 * again. At `compact`, where the title row is drawn twice as large, the name keeps its room: a warning is a dot and the edit
 * steps lose their count, each saying it in its tip.
 */
export function Badges({
  store,
  id,
  p,
  stale,
  busy,
  liked,
  lacks,
  unfit,
  held,
  compact,
}: {
  store: Store
  id: string
  p: ImageParams
  stale: string | null
  busy: boolean
  liked: boolean
  lacks: number
  unfit: string | null
  held: PlaceBlocker | null
  compact: boolean
}) {
  const cost = p.results[p.current]?.made?.cost
  // `tip` is the state and why, 「状态：原因」, which a dot says; beside the word drawn, `beside` may leave the word out.
  const warn = (word: string, tip: string, beside = tip) =>
    compact ? (
      <span className="card2d-tag warn dot" role="img" aria-label={word} data-tip={tip} />
    ) : (
      <span className="card2d-tag warn" data-tip={beside}>
        {word}
      </span>
    )
  return (
    <>
      {cost && <span className="card2d-tag">{money(cost)}</span>}
      {!p.recipe && <span className="card2d-tag">导入</span>}
      <StepsTag store={store} id={id} p={p} busy={busy} compact={compact} />
      {lacks > 0 && warn(`缺 ${lacks} 项`, `缺 ${lacks} 项：缺少的模型和插件`, '缺少的模型和插件')}
      {unfit && warn(BLOCKED.unsupported, unfit)}
      {held && warn(held.label, held.reason)}
      {stale && warn('已改动', `已改动：${stale}`, stale)}
      {liked && (
        <span className="card2d-liked" role="img" aria-label="喜欢">
          <Heart filled />
        </span>
      )}
    </>
  )
}

/**
 * The ✎ badge of picture `id`'s edit steps, how many it has; while any of them is out of date and it is not `busy`
 * making them again, a warning that what the picture shows is behind them, as 已改动 says of its recipe.
 */
function StepsTag({ store, id, p, busy, compact }: { store: Store; id: string; p: ImageParams; busy: boolean; compact: boolean }) {
  const count = stepsOf(p).length
  const stale = staleSteps(stepChain(p))
  if (stale.length && !busy) return <StaleSteps store={store} id={id} p={p} stale={stale} compact={compact} />
  return count ? (
    <span className="card2d-tag" data-tip={`${count} 个编辑步骤`}>
      <Pencil />
      {!compact && count}
    </span>
  ) : null
}

/**
 * The ✎ badge of picture `id`'s edit steps, `stale` of them out of date: 待更新 and how many, or, when one of those cannot
 * run, what keeps the first such from running, in the words its edit steps say it in (`blockerWords`). Only a picture
 * with a step out of date has its steps checked.
 */
function StaleSteps({ store, id, p, stale, compact }: { store: Store; id: string; p: ImageParams; stale: Link[]; compact: boolean }) {
  const { checks } = useStepChecks(store, id, p, useEditSteps(store))
  const blocked = stale.map((l) => blockerWords(checks.get(l.step.id))).find((b) => b !== undefined)
  return (
    <span className="card2d-tag warn" data-tip={blocked?.tip ?? `待更新：${stale.length} 个编辑步骤`}>
      <Pencil />
      {!compact && (blocked?.word ?? stale.length)}
    </span>
  )
}
