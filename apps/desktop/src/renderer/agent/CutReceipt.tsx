import type { Receipt } from '@picreation/kernel/shared/agent'
import type { CreationProgress } from '@picreation/kernel/shared/creation'
import { filmPlace } from '@picreation/kernel/shared/film'
import { useMemo, useState } from 'react'
import { creationStatus, deliveryOf } from '../activity/words'
import { exportRecord } from '../film/exports'
import * as icon from '../icons'
import { holds, useStore, type Store } from '../store'
import { Status } from '../ui/labels'
import { editingStep, pageTurn, showAgentNode, showCutStep } from './follow'
import { cutOutcome } from './receiptText'
import { liveDesk } from './useCutDesk'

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

/** The old snapshot can pin a receipt's file, but only the matching live plan can speak for its current review. */
export function useReceiptDelivery(store: Store, receipt: Receipt | undefined) {
  const live = useStore(store, (s) => (receipt?.exportId && s.agent?.creation?.turn === receipt.turn ? s.agent.creation : undefined))
  const original = useStore(store, (s) =>
    receipt?.exportId ? deliveryOf(s.results.findLast(({ end }) => end.turn === receipt.turn)?.end.creation) : undefined,
  )
  const pinned = original && original.exportId === receipt?.exportId ? original : undefined
  const now = deliveryOf(live)
  const matches =
    now && now.exportId === receipt?.exportId && (!pinned || (pinned.episodeId === now.episodeId && pinned.asset === now.asset))
  const delivery = useDelivery(store, matches ? now : (pinned ?? receipt?.exportId))
  const verdict =
    delivery &&
    live &&
    matches &&
    !receipt.undone &&
    ((live.state === 'partial' && receipt.outcome === 'unverified') || (live.state === 'delivered' && receipt.outcome === 'done'))
      ? creationStatus(live)
      : undefined
  return { delivery, verdict }
}

/** The sheet owns the ledger, undo and costs. Keep an unfinished edit actionable even when the sheet stayed closed. */
export function CutReceipt({
  store,
  receipt,
  inSheet = false,
  onDismiss,
}: {
  store: Store
  receipt: Receipt
  inSheet?: boolean
  onDismiss?(): void
}) {
  const [details, setDetails] = useState(false)
  const { outcome, message, reply, exportId, turn } = receipt
  const step = receipt.undone ? undefined : editingStep(receipt.step)
  const place = step && 'node' in step ? filmPlace(step.node) : null
  const status = cutOutcome(outcome)
  const node = useStore(store, (s) => step && 'node' in step && s.doc.nodes[step.node])
  const { delivery, verdict } = useReceiptDelivery(store, receipt)
  const label = verdict ?? status
  const canContinue = useStore(
    store,
    (s) => s.online && !s.agentSending && !pageTurn(s) && holds(s, 'edit') && s.agentPrompts.some((p) => p.turn === turn),
  )
  // Never present an unverified delivery claim as the outcome of an inspection.
  const quote = (status || !inSheet) && reply && reply !== message
  const separate = quote && (verdict || (message && (outcome === 'partial' || outcome === 'unverified')))
  const visit = () => {
    if (step) {
      if ('node' in step) {
        if (node) showAgentNode(store, step.node)
      } else showCutStep(store, step)
    } else if (delivery) {
      // A declined inspection need not have an editing step. Find its actual source, not a namesake in another episode.
      const { episode, record } = delivery
      showCutStep(store, { episodeId: episode.id, cutId: record.cutId, frame: record.range?.start ?? 0, rev: store.state.rev })
    } else {
      const desk = liveDesk(store)
      const recent = desk?.turn === turn && desk.visits.at(-1)
      if (recent) showCutStep(store, { episodeId: recent.episodeId, cutId: recent.cutId, frame: 0, rev: recent.rev })
    }
  }
  return (
    <div className="agent-visit" role="status" aria-label="Agent 这一轮的结果">
      {!inSheet && label && <Status tone={label.tone}>{label.word}</Status>}
      {step &&
        (place && !['cut', 'shot', 'story'].includes(place.type) ? (
          step.label
        ) : (
          <button
            type="button"
            className="link"
            data-tip="前往查看"
            disabled={'node' in step && !node}
            onClick={() => {
              visit()
              if (inSheet) store.set({ result: null })
            }}
          >
            {step.label}
          </button>
        ))}
      {step?.reason && <span className="agent-reason">{step.reason}</span>}
      {status && message && (
        <span className="receipt-message">
          {verdict && inSheet && '当前：'}
          {message}
        </span>
      )}
      {quote && (!separate || details) && (
        <span className="receipt-message">
          {separate && '小派原话：'}
          {reply}
        </span>
      )}
      {separate && (
        <button type="button" className="link" aria-expanded={details} onClick={() => setDetails(!details)}>
          明细
        </button>
      )}
      {exportId && (
        <button type="button" className="link" disabled={!delivery} onClick={delivery?.open}>
          {delivery ? '查看成片' : '成片记录不可用'}
        </button>
      )}
      {status && !verdict && canContinue && !receipt.undone && (
        <button
          type="button"
          className="link receipt-next"
          data-tip="打开输入框，填写后再发送，不会重做上一轮"
          onClick={() => {
            visit()
            store.set({ result: null, openAgent: true })
          }}
        >
          {status.next}
        </button>
      )}
      {onDismiss && <icon.CancelButton small label="收起结果" onClick={onDismiss} />}
    </div>
  )
}
