import type { Receipt } from '@picreation/kernel/shared/agent'
import type { CreationProgress, CreationSnapshot } from '@picreation/kernel/shared/creation'
import { filmPlace } from '@picreation/kernel/shared/film'
import type { TalkEnd, TalkTurn } from '@picreation/kernel/shared/talk'
import { useMemo } from 'react'
import { creationStatus, deliveryOf } from '../activity/words'
import { exportRecord } from '../film/exports'
import { useStore, type Store } from '../store'
import { Status } from '../ui/labels'
import { editingStep, showAgentNode, showCutStep } from './follow'
import { cutOutcome } from './receiptText'

export type Delivery = NonNullable<CreationProgress['steps'][number]['delivery']>

/** A receipt names an export; a verified plan also pins its episode and file. */
export function useDelivery(store: Store, target: string | Delivery | undefined) {
  const doc = useStore(store, (s) => (target ? s.doc : null))
  return useMemo(() => {
    if (!doc || !target) return
    const delivery = typeof target === 'string' ? exportRecord(doc, target) : exportRecord(doc, target.exportId, target.episodeId)
    if (!delivery || (typeof target !== 'string' && delivery.record.video.asset !== target.asset)) return
    const { episode, record } = delivery
    const { current } = store.operation()
    const open = () => {
      if (!current() || store.state.doc !== doc) return
      const start = record.range?.start ?? 0
      const reviewPoints =
        typeof target === 'string' ? undefined : target.reviewPoints?.filter(({ frame }) => frame >= start && frame < start + record.frames)
      store.set({ exportDialog: { record, reviewPoints }, result: null })
    }
    return { episode, record, open }
  }, [store, doc, target])
}

/** What 小派's conversation keeps of how a turn ended, of which its receipt may know better by now. */
export type Ending = TalkEnd & Pick<TalkTurn, 'turn'> & Pick<Receipt, 'undone'>

/**
 * The film the turn exported and the step it ended at. `plan` is what the record has of the film then: it can pin the
 * file, but only the matching live plan can speak for its current review.
 */
export function CutReceipt({
  store,
  end,
  plan,
  last,
}: {
  store: Store
  end: Ending
  plan: CreationSnapshot | undefined
  /** No turn came after it, which would have answered what it waited for. */
  last: boolean
}) {
  const { exportId, turn, outcome } = end
  const live = useStore(store, (s) => (exportId && s.agent?.creation?.turn === turn ? s.agent.creation : undefined))
  const original = exportId ? deliveryOf(plan) : undefined
  const pinned = original?.exportId === exportId ? original : undefined
  const now = deliveryOf(live)
  const matches = now && now.exportId === exportId && (!pinned || (pinned.episodeId === now.episodeId && pinned.asset === now.asset))
  const delivery = useDelivery(store, matches ? now : (pinned ?? exportId))
  const settled = live && ((live.state === 'partial' && outcome === 'unverified') || (live.state === 'delivered' && outcome === 'done'))
  const status =
    delivery && matches && !end.undone && settled ? creationStatus(live) : last || outcome !== 'waiting' ? cutOutcome(outcome) : undefined
  const step = end.undone ? undefined : editingStep(end.step)
  const node = useStore(store, (s) => step && 'node' in step && s.doc.nodes[step.node])
  const place = step && 'node' in step ? filmPlace(step.node) : null
  if (!status && !step && !exportId) return null
  return (
    <div className="agent-visit">
      {status && <Status tone={status.tone}>{status.word}</Status>}
      {step &&
        (place && !['cut', 'shot', 'story'].includes(place.type) ? (
          step.label
        ) : (
          <button
            type="button"
            className="link"
            data-tip="前往查看"
            disabled={'node' in step && !node}
            onClick={() => ('node' in step ? showAgentNode(store, step.node) : void showCutStep(store, step))}
          >
            {step.label}
          </button>
        ))}
      {!step && delivery && status?.tone === 'warn' && (
        <button
          type="button"
          className="link"
          data-tip="到剪辑里处理验片问题"
          onClick={() => {
            const { episode, record } = delivery
            showCutStep(store, { episodeId: episode.id, cutId: record.cutId, frame: record.range?.start ?? 0, rev: store.state.rev })
          }}
        >
          去剪辑查看
        </button>
      )}
      {step?.reason && <span className="agent-reason">{step.reason}</span>}
      {exportId && (
        <button type="button" className="link" disabled={!delivery} onClick={delivery?.open}>
          {delivery ? '查看成片' : '成片记录不可用'}
        </button>
      )}
    </div>
  )
}
