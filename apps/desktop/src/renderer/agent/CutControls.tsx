import type { AgentTurn } from '@picreation/kernel/shared/agent'
import type { CutDesk, CutVisit } from '@picreation/kernel/shared/cutDesk'
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import * as act from '../actions'
import { api } from '../bridge'
import { reportBeforePrompt } from '../canvas/viewReport'
import * as icon from '../icons'
import { useStore, type Store } from '../store'
import { Stat } from '../ui/labels'
import { editingStep, followBlocked, pageTurn } from './follow'
import { activity, spendText } from './receiptText'
import { openCutVisit } from './useCutDesk'

/** An automatically opened proposal stays closed once dismissed. Following again is an explicit request to revisit it. */
export function useProposal(store: Store, desk: CutDesk | undefined, pending: CutVisit | undefined, manual: boolean, covered: boolean) {
  const ready = useStore(store, (s) => {
    if (!pending) return false
    const active = pageTurn(s)
    return (
      !!active &&
      active.turn === desk?.turn &&
      !active.stopping &&
      s.rev >= pending.rev &&
      !s.home &&
      !s.exportDialog &&
      !s.agentSending &&
      !s.question &&
      s.place.place === 'canvas'
    )
  })
  const opened = useRef<{ turn: string; visit: string } | null>(null)
  useLayoutEffect(() => {
    if (manual) {
      opened.current = null
      return
    }
    if (!ready || covered || !desk || !pending) return
    if (opened.current?.turn === desk.turn && opened.current.visit === pending.id) return
    if (followBlocked(store.state, desk.turn)) {
      store.set({ agentManual: desk.turn, agentSeek: null })
      return
    }
    opened.current = { turn: desk.turn, visit: pending.id }
    openCutVisit(store, desk.turn, pending)
  }, [store, manual, ready, covered, desk, pending])
}

export function ChangeLink({ store, desk, visit }: { store: Store; desk: CutDesk; visit: CutVisit }) {
  const pending = visit.state === 'pending'
  return (
    <button
      className="agent-changes-link"
      type="button"
      aria-label={pending ? '查看待确认改动' : '查看剪辑改动'}
      data-pending={pending}
      data-tip={`${visit.name} · ${visit.title}`}
      onClick={() => {
        if (!pending && pageTurn(store.state)?.turn === desk.turn) store.set({ agentManual: desk.turn, agentSeek: null })
        openCutVisit(store, desk.turn, visit)
      }}
    >
      <icon.Eye />
      {pending ? `待确认 · ${visit.groups.length} 组` : `剪辑改动 · ${desk.visits.length} 步`}
    </button>
  )
}

/** Following only moves the view. Pausing holds the next operation. Taking over leaves already submitted work alone. */
export function CutActivity({
  store,
  turn,
  manual,
  compact,
  recent,
  changes,
  status,
}: {
  store: Store
  turn: AgentTurn
  manual: boolean
  compact: boolean
  recent: CutVisit | undefined
  changes: ReactNode
  status: ReactNode
}) {
  const { label, tip, text } = spendText(turn)
  const [changing, setChanging] = useState(false)
  const pause = async () => {
    setChanging(true)
    try {
      if (turn.pause) {
        const { current } = store.operation()
        if (!(await act.allSaved('发送')) || !current()) return
        await reportBeforePrompt(store)
        if (!current() || pageTurn(store.state)?.turn !== turn.turn) return
      }
      await api.agentPause(turn.turn, !turn.pause)
    } catch (error) {
      act.failed(error)
    } finally {
      setChanging(false)
    }
  }
  const takeOver = () => {
    store.set({ agentManual: turn.turn, agentSeek: null })
    void api.agentAbort(turn.turn).catch(act.failed)
  }
  const target = recent?.state === 'pending' ? undefined : editingStep(turn.step)
  const step = target?.label ?? recent?.title
  const reason = target ? target.reason : recent?.reason
  return (
    <div className="agent-activity">
      <div className="agent-activity-text" role="status">
        {status}
        {step && step !== activity(turn) && <span className="agent-last">{step}</span>}
        {reason && <span className="agent-reason">{reason}</span>}
      </div>
      {changes}
      {!compact && (
        <span className="agent-spend" data-tip={tip}>
          <Stat label={label} mono>
            {text}
          </Stat>
        </span>
      )}
      <div className="agent-actions">
        <button
          type="button"
          className="link"
          disabled={turn.stopping}
          data-tip={manual ? '回到小派正在编辑的位置' : '自己查看其他位置，小派继续工作'}
          onClick={() =>
            store.set({
              agentManual: manual ? null : turn.turn,
              agentSeek: null,
              ...(manual && store.state.agentPrompts[0]?.turn === turn.turn && { followPrompt: { turn: turn.turn } }),
            })
          }
        >
          {manual ? '跟随小派' : '取消跟随'}
        </button>
        {compact ? (
          <button className="link" type="button" onClick={() => store.set({ openAgent: true })}>
            展开小派
          </button>
        ) : (
          <>
            <button
              type="button"
              className="pill"
              data-tip={turn.pause ? '继续这一轮，不重做已完成的操作' : '完成当前操作后暂停'}
              disabled={changing || turn.stopping}
              onClick={() => void pause()}
            >
              <icon.Play playing={!turn.pause} />
              {turn.pause ? '继续' : '暂停'}
            </button>
            <button
              type="button"
              className="pill"
              data-tip="停止这一轮，保留修改。已提交的生成会继续完成"
              disabled={turn.stopping}
              onClick={takeOver}
            >
              <icon.Stop />
              停止并接管
            </button>
          </>
        )}
      </div>
    </div>
  )
}
