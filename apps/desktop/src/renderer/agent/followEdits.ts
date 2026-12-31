/** Follow live writes, running pictures and the verified final choice for the prompt sent here. A step can just be a look,
 * and an agent's account alone does not tell this page's turn from a second window's. */
import type { ActivityView } from '@picreation/kernel/shared/activity'
import { builtinAgent } from '@picreation/kernel/shared/agent'
import { filmPlace } from '@picreation/kernel/shared/film'
import { readImage, shownResult } from '@picreation/kernel/shared/image'
import { onCanvas } from '@picreation/kernel/shared/nodeTypes'
import { useEffect } from 'react'
import { api, client } from '../bridge'
import { goTo } from '../pages'
import { drafterOf, holds, type State, type Store } from '../store'
import { agentNavigation, deskFor, followBlocked, followStep } from './follow'
import { LINGER_MS } from './marks'
import { hasSheet, recommendationOf } from './results'

/** The target must be among the changes, not just something passed to the tool. A shot or clip takes precedence
 * over ancillary records made in the same call. A deleted card has nowhere to fly to. */
function written({ targets, changes, tool, steps }: ActivityView) {
  if (!changes?.length || !targets?.length) return
  const changed = (target: { id: string }) => changes.some((c) => c.node === target.id && (c.field !== 'card' || c.after))
  // A script write backs up the old version, and a storyboard edit can also re-time the cut.
  const story = tool === 'write_script' || tool === 'edit_shots'
  const target =
    (story ? targets.find((t) => filmPlace(t.id)?.type === 'story' && changed(t)) : undefined) ??
    targets.findLast((t) => t.piece && changed(t)) ??
    targets.findLast((t) => changed(t) && changes.some((c) => c.node === t.id && !c.line && c.field !== 'position')) ??
    targets.findLast(changed)
  if (!target) return
  const { id, piece } = target
  const place = filmPlace(id)
  const rev = steps?.reduce((latest, step) => Math.max(latest, step.rev), 0) ?? 0
  if (!place) return { id, rev, workspace: 'canvas' as const }
  const { type, episode, item } = place
  if (!episode) return
  const at = { id, rev, episode }
  if (type === 'cut' && item) return { ...at, workspace: 'edit' as const, cut: item, piece }
  if (type === 'shot') return { ...at, workspace: 'board' as const, piece: item }
  if (type === 'story') {
    if (tool !== 'write_script' && (piece || tool === 'edit_shots' || changes.some((c) => c.field === 'shots')))
      return { ...at, workspace: 'board' as const, piece }
    return { ...at, workspace: 'script' as const }
  }
}

/** The dock stays mounted as the pages turn. Listen before a prompt is taken: its activity can beat the RPC answer,
 * and its last edit can be drawn after the turn is already over. Reading history never moves the page. */
export function useFollowEdits(store: Store): void {
  useEffect(() => {
    const early: ActivityView[] = []
    const seen = new Set<string>()
    const queue: NonNullable<ReturnType<typeof written>>[] = []
    let prompt: State['followPrompt'] = null
    let ended = false
    let picked = false
    let showing = false
    let frame = 0
    let until = 0
    let next: ReturnType<typeof setTimeout> | undefined
    const interrupt = () => {
      cancelAnimationFrame(frame)
      clearTimeout(next)
      next = undefined
      until = 0
      queue.length = 0
      showing = false
    }
    const release = (event?: Event) => {
      if (!store.state.followPrompt) return
      // Folding the line and opening this turn's sheet are part of watching it. A pan or another press still takes over.
      if (event && event.target !== window && event.target instanceof Element) {
        if (event instanceof KeyboardEvent && event.key === 'Escape' && event.target.matches('.agent-field')) return
        // Its button folds it too, by a press or a key; Escape there only while it is open.
        const pressed = event.type === 'pointerdown' || (event instanceof KeyboardEvent && (event.key === 'Enter' || event.key === ' '))
        const folds = pressed || (event instanceof KeyboardEvent && event.key === 'Escape' && store.state.agentLine)
        if (folds && event.target.closest('.ask-agent')) return
        if (
          prompt?.turn &&
          !store.state.result &&
          pressed &&
          event.target.closest('[data-result-turn]')?.getAttribute('data-result-turn') === prompt.turn
        )
          return
      }
      store.set({ followPrompt: null, agentEdit: null })
    }
    const take = (entry: ActivityView) => {
      if (picked || entry.turn !== prompt?.turn) return
      if (entry.kind === 'end') {
        ended = true
        return
      }
      // Runs it started may finish after the turn. An undo/redo or a cost update can tell the same entry again.
      if (ended && entry.kind !== 'run') return
      if (entry.outcome !== 'done' || seen.has(entry.id)) return
      seen.add(entry.id)
      const edit = !entry.undone && written(entry)
      if (!edit) return
      // The document is live, not a replay. In a burst, only the latest destination on each page is still useful.
      const older = queue.findIndex((item) => item.workspace === edit.workspace)
      if (older >= 0) queue.splice(older, 1)
      queue.push(edit)
    }
    const show = (): void => {
      const state = store.state
      if (prompt !== state.followPrompt) {
        prompt = state.followPrompt
        if (!prompt?.turn) {
          ended = false
          picked = false
          seen.clear()
          interrupt()
        } else for (const entry of early) take(entry)
        early.length = 0
      }
      if (!prompt) return
      if (!state.online || state.paused || state.closed || state.signedOut || !hasSheet(state) || !holds(state, 'edit')) return release()
      const { turn } = prompt
      if (!turn || picked || state.agentSending) return
      if (turn !== state.agentPrompts[0]?.turn || state.agentManual === turn) return release()
      const choice = recommendationOf(state)
      const running = state.agent?.running.find((t) => t.turn === turn && t.client === client)
      const picture = choice?.node ?? (!ended && running?.activePicture)
      if (!picture) {
        if (!showing && !queue.length) return
        // A precise tool visit, not the generic cut record written by the same call, owns the playhead.
        const owner = running ?? state.agent?.receipts.find((r) => r.turn === turn && r.client === client)
        if (owner && 'undone' in owner && owner.undone) return interrupt()
        const step = followStep(owner, deskFor(store, owner))
        if (owner?.desk?.pending || (step && (queue[0]?.rev ?? 0) <= step.rev)) return interrupt()
      }
      if (picture) {
        // Never replay the queued cards or the previous run's completion after this one. If the document is behind,
        // wait for the card only while it is still the destination; a progress refresh must not restart the flight.
        queue.length = 0
        if (!choice && state.agents.some((a) => a.id === turn && a.stopped)) return release()
        if (!choice && state.agentEdit?.workspace === 'canvas' && state.agentEdit.ids[0] === picture) return
        const card = readImage(state.doc.nodes[picture])
        if (!card || (choice && shownResult(card)?.asset !== choice.asset)) return
        // Supersede even a flight in progress. Its cleanup stops it at its current frame, where this one starts.
        interrupt()
        picked = !!choice
        queue.push({ workspace: 'canvas', id: picture, rev: 0 })
      }
      if (showing || !queue.length) return
      const edit = queue[0]!
      if (state.rev < edit.rev) return
      const node = state.doc.nodes[edit.id]
      if (!node && !edit.rev && queue.length === 1) return
      if (!node || (edit.workspace === 'canvas' && !onCanvas(node.type))) {
        queue.shift()
        return show()
      }
      if (followBlocked(state, turn)) return release()
      // A mark lasts long enough to read. Keep its page for that long too, without holding up the agent.
      const remaining = until - performance.now()
      if (remaining > 0 && state.agentEdit?.workspace !== edit.workspace) {
        next ??= setTimeout(() => {
          next = undefined
          show()
        }, Math.ceil(remaining))
        return
      }
      queue.shift()
      showing = true
      const request = prompt
      const arrived = () => {
        if (request !== store.state.followPrompt) return
        frame = requestAnimationFrame(() => {
          until = performance.now() + LINGER_MS
          showing = false
          show()
        })
      }
      agentNavigation(store, () => {
        if (edit.workspace === 'canvas') {
          store.set({ agentEdit: { workspace: 'canvas', ids: [edit.id], arrived } })
          if (state.workspace !== 'canvas') goTo(store, {})
          return
        }
        const { workspace, episode } = edit
        const piece = workspace === 'script' ? undefined : edit.piece
        const cuts = workspace === 'edit' ? { ...state.opened.cuts, [episode]: edit.cut } : state.opened.cuts
        store.set({ agentEdit: { workspace, piece }, agentLine: false })
        goTo(store, { workspace, shot: workspace === 'board' ? (piece ?? null) : null, opened: { episode, cuts } })
        arrived()
      })
    }
    const stop = store.subscribe(show)
    const off = api.on('activity', ({ own, entry }) => {
      if (!prompt || own || !entry?.turn || (entry.kind === 'tool' && entry.effect === 'read')) return
      if (entry.kind !== 'tool' && entry.kind !== 'edit' && entry.kind !== 'run' && entry.kind !== 'end') return
      if (entry.actor !== builtinAgent(store.state.principal.account) || (entry.account && entry.account !== drafterOf(store.state))) return
      if (!prompt.turn) return void early.push(entry)
      take(entry)
      show()
    })
    const kinds = ['pointerdown', 'wheel', 'keydown', 'beforeinput'] as const
    for (const kind of kinds) window.addEventListener(kind, release, { capture: true, passive: true })
    return () => {
      stop()
      off()
      interrupt()
      for (const kind of kinds) window.removeEventListener(kind, release, { capture: true })
    }
  }, [store])
}
