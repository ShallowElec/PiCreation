/** Follow only writes reported live for the prompt sent here. A step at a card can just be a look, and an agent's
 * account alone does not tell this page's turn from a second window's. */
import type { ActivityView } from '@picreation/kernel/shared/activity'
import { builtinAgent } from '@picreation/kernel/shared/agent'
import { filmPlace } from '@picreation/kernel/shared/film'
import { onCanvas } from '@picreation/kernel/shared/nodeTypes'
import { useEffect } from 'react'
import { api } from '../bridge'
import { held } from '../modal'
import { goTo } from '../pages'
import { drafterOf, holds, type State, type Store } from '../store'
import { left } from '../unsaved'
import { LINGER_MS } from './marks'
import { hasSheet } from './results'

function busy(state: State): boolean {
  const { focus, question, result, exportDialog, filmPlays, following } = state
  if (held() || question || result || exportDialog || filmPlays || following || left().length) return true
  if (focus.depth || focus.edit || focus.review || focus.comparing || state.growing || state.drafts.length) return true
  const field = document.activeElement
  if (!field?.matches('input, textarea, select, [contenteditable="true"]')) return false
  // A quick call can finish before React clears the words just sent. Further typing releases follow on the first key.
  if (!field.matches('.agent-field')) return true
  const words = (field as HTMLTextAreaElement).value.trim()
  return !!words && words !== state.agentPrompts[0]?.text
}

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
 * and its last edit can be drawn after the turn is already over. Neither a receipt nor a history read moves the page. */
export function useFollowEdits(store: Store): void {
  useEffect(() => {
    const early: ActivityView[] = []
    const seen = new Set<string>()
    const queue: NonNullable<ReturnType<typeof written>>[] = []
    let prompt: State['followPrompt'] = null
    let ended = false
    let showing = false
    let frame = 0
    let until = 0
    let next: ReturnType<typeof setTimeout> | undefined
    const release = () => {
      if (store.state.followPrompt) store.set({ followPrompt: null, agentEdit: null })
    }
    const take = (entry: ActivityView) => {
      if (entry.turn !== prompt?.turn) return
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
          seen.clear()
          cancelAnimationFrame(frame)
          clearTimeout(next)
          next = undefined
          until = 0
          queue.length = 0
          showing = false
        } else for (const entry of early) take(entry)
        early.length = 0
      }
      if (!prompt) return
      if (!state.online || state.paused || state.closed || state.signedOut || !hasSheet(state) || !holds(state, 'edit')) return release()
      if (showing || !queue.length) return
      const edit = queue[0]!
      if (state.rev < edit.rev) return
      const node = state.doc.nodes[edit.id]
      if (!node && !edit.rev && queue.length === 1) return
      if (!node || (edit.workspace === 'canvas' && !onCanvas(node.type))) {
        queue.shift()
        return show()
      }
      if (busy(state)) return release()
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
      if (edit.workspace === 'canvas') {
        const box = document.querySelector('.agent-dock')?.getBoundingClientRect()
        const clear = box?.height ? { x: box.left, y: box.top, w: box.width, h: box.height } : null
        store.set({ agentEdit: { workspace: 'canvas', ids: [edit.id], clear, arrived } })
        if (state.workspace !== 'canvas') goTo(store, {})
        return
      }
      const { workspace, episode } = edit
      const piece = workspace === 'script' ? undefined : edit.piece
      const cuts = workspace === 'edit' ? { ...state.opened.cuts, [episode]: edit.cut } : state.opened.cuts
      store.set({ opened: { episode, cuts }, agentEdit: { workspace, piece }, agentLine: false })
      goTo(store, { workspace, shot: workspace === 'board' ? (piece ?? null) : null })
      arrived()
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
      cancelAnimationFrame(frame)
      clearTimeout(next)
      for (const kind of kinds) window.removeEventListener(kind, release, { capture: true })
    }
  }, [store])
}
