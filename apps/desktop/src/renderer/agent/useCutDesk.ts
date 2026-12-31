import type { CutDesk, CutVisit } from '@picreation/kernel/shared/cutDesk'
import { useEffect } from 'react'
import { wordsOf } from '../../shared/failure'
import { api, client } from '../bridge'
import { goTo } from '../pages'
import { openPanel } from '../panels'
import { holds, useStore, type State, type Store } from '../store'
import { toast } from '../toast'
import { deskFor, pageTurn, showCutStep } from './follow'

/** A steer can never refer to a previous turn's changes. Receipts are shared across pages, their desks are not. */
function source(s: State) {
  if (!s.online || s.paused || s.closed || s.signedOut || !holds(s, 'edit')) return
  const running = pageTurn(s)
  if (running) return running
  // Undoing the latest edit must not turn a correction into a decision on an older desk.
  const receipt = s.agent?.receipts.find((r) => r.client === client && r.desk)
  return receipt?.undone ? undefined : receipt
}

function current(store: Store) {
  if (store.state.agentDesk) return deskFor(store, source(store.state))
}

export const liveDesk = (store: Store) => current(store)?.desk

/** The line and timeline mount independently. Only the first reader starts a request; late replies cannot replace it. */
export function useCutDesk(store: Store): { desk?: CutDesk; refreshing?: CutDesk; error?: string; loading: boolean } {
  const documentId = useStore(store, (s) => s.documentId)
  const owner = useStore(store, source)
  const turn = owner?.turn
  const version = owner?.desk?.version
  const entry = useStore(store, () => current(store))
  const connection = store.cuts
  // Keep an already open panel mounted through a refresh, never presenting the old version for a decision.
  const refreshing = useStore(store, ({ agentDesk }) =>
    agentDesk && agentDesk.documentId === documentId && agentDesk.turn === turn && agentDesk.connection === connection
      ? (agentDesk.desk ?? agentDesk.refreshing)
      : undefined,
  )
  useEffect(() => {
    if (!turn || version === undefined || entry || current(store)) return
    const request = { documentId, turn, version, connection, ...(refreshing && { refreshing }) }
    store.set({ agentDesk: request })
    void api.agentCutDesk(documentId, turn).then(
      (desk) => {
        if (store.state.agentDesk !== request) return
        const matches = desk.documentId === documentId && desk.turn === turn && desk.version === version
        store.set({
          agentDesk: matches ? { documentId, turn, version, connection, desk } : { ...request, error: '剪辑改动已更新，请重新加载' },
        })
      },
      (error: unknown) => {
        if (store.state.agentDesk === request) store.set({ agentDesk: { ...request, error: wordsOf(error, '无法读取剪辑改动').message } })
      },
    )
  }, [store, documentId, turn, version, connection, entry, refreshing])
  if (entry?.desk) return { desk: entry.desk, loading: false }
  if (entry?.error) return { error: entry.error, loading: false }
  if (version === undefined) return { loading: false }
  return { loading: true, ...(refreshing && { refreshing }) }
}

/** A pending item might not exist yet. Anchor the panel to the visit, not to the clip selected by the editor. */
export function openCutVisit(store: Store, turn: string, visit: CutVisit): void {
  const desk = liveDesk(store)
  if (desk?.turn !== turn || !desk.visits.includes(visit)) {
    toast('剪辑改动已更新，请重新选择')
    return
  }
  const { episodeId, cutId, rev, groups, applied } = visit
  if (store.state.rev < rev) {
    toast('剪辑还在同步，请稍后查看')
    return
  }
  const mark = (groups.find((group) => applied.includes(group.id)) ?? groups[0])?.marks[0]
  const frame = (visit.state === 'applied' ? mark?.after : mark?.before)?.start ?? mark?.after?.start ?? mark?.before?.start ?? 0
  const clip = mark && mark.track !== 'cut' ? mark.item : undefined
  const review = () => {
    store.set({ agentVisit: { turn, visit: visit.id } })
    openPanel(store, 'right', true)
  }
  if (showCutStep(store, { episodeId, cutId, rev, frame, ...(clip && { clip }) }, review)) return
  // A version deleted during review must still offer the way to skip that proposal.
  if (visit.state === 'pending') goTo(store, { workspace: 'edit' }, { around: (move) => void (move() && review()) })
}
