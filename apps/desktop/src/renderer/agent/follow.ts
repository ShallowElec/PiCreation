import type { AgentStep, AgentTurn, CutTarget, Receipt } from '@picreation/kernel/shared/agent'
import { filmPlace, readFilm } from '@picreation/kernel/shared/film'
import { APP } from '@picreation/kernel/shared/nodeTypes'
import { useLayoutEffect, useRef } from 'react'
import { client } from '../bridge'
import { OWN_WHEEL } from '../canvas/hooks/useWheel'
import { keymapOf, matchKey, withKeys } from '../keymap'
import { held } from '../modal'
import { goTo, keepsPage, type Target } from '../pages'
import { whenContext } from '../registry'
import { holds, useStore, type State, type Store } from '../store'
import { toast } from '../toast'
import { left } from '../unsaved'
import { recommendationOf } from './results'

/** A page can see other turns of the same account; only its own may move it or take instructions from it. */
export const pageTurn = (s: State) => s.agent?.running.findLast((turn) => turn.client === client)

/** A plain ledger target can be a read. Only followEdits knows which records were actually written. */
export const editingStep = (step?: AgentStep) => (step && (!('node' in step) || step.reason) ? step : undefined)

/** A receipt can outlive both the document and the connection on which the desk was read. */
export function deskFor(store: Store, owner?: AgentTurn | Receipt) {
  const { agentDesk, documentId } = store.state
  if (!agentDesk || agentDesk.documentId !== documentId || agentDesk.connection !== store.cuts) return
  if (owner?.turn === agentDesk.turn && owner.desk?.version === agentDesk.version) return agentDesk
}

/** A timeline inspection reports a frame too. Unlike a directed production stage, it needs a matching write to move the view. */
const directed = (step: AgentStep) => 'node' in step || (step.workspace && (step.shot || step.reason))

export function followStep(owner: AgentTurn | Receipt | undefined, entry: State['agentDesk'] | undefined) {
  if (!owner || owner.desk?.pending || ('activePicture' in owner && owner.activePicture)) return
  const step = editingStep(owner.step)
  if (!step || 'node' in step || directed(step)) return step
  const visit = entry?.desk?.visits.at(-1)
  if (
    visit?.state !== 'applied' ||
    !visit.applied.length ||
    visit.episodeId !== step.episodeId ||
    visit.cutId !== step.cutId ||
    visit.rev !== step.rev
  )
    return
  if (step.clip) {
    const group = visit.groups.find((g) => g.marks.some((mark) => mark.item === step.clip))
    if (!group || !visit.applied.includes(group.id)) return
  }
  return step
}

export function followBlocked(state: State, turn: string): boolean {
  const { focus, question, result, exportDialog, filmPlays, following } = state
  if (keepsPage() || held() || question || exportDialog || filmPlays || following || left().length) return true
  if (result && !state.results.some(({ end }) => end.id === result && end.turn === turn)) return true
  if (focus.depth || focus.edit || focus.review || focus.comparing || state.growing || state.drafts.length) return true
  const field = document.activeElement
  if (!field?.matches('input, textarea, select, [contenteditable="true"]')) return false
  // A quick call can finish before React clears the words just sent. Further typing releases follow on the first key.
  if (!field.matches('.agent-field')) return true
  const words = (field as HTMLTextAreaElement).value.trim()
  return !!words && words !== state.agentPrompts[0]?.text
}

// Store notifications are synchronous. A visit can change both the episode and the page without counting as two manual moves.
const visiting = new WeakSet<Store>()

export function agentNavigation(store: Store, show: () => void) {
  visiting.add(store)
  try {
    show()
  } finally {
    visiting.delete(store)
  }
}

/** `arrived` belongs to the visit: it waits with it where the page asks first, and does not happen where that is refused. */
function visit(store: Store, target: Target, arrived?: () => void) {
  goTo(
    store,
    { seek: null, ...target },
    {
      around: (move) =>
        agentNavigation(store, () => {
          if (!move()) return
          store.set({ agentEdit: null })
          arrived?.()
        }),
    },
  )
}

function showCut(store: Store, target: CutTarget, arrived?: () => void): boolean {
  const { episodeId, cutId, workspace = 'edit', shot } = target
  const { doc, opened } = store.state
  const episode = readFilm(doc.nodes).film.episodes.find((e) => e.id === episodeId)
  if (!episode) return false
  const edit = workspace === 'edit'
  if (edit && !episode.cuts.some((cut) => cut.id === cutId)) return false
  const cuts = edit && opened.cuts[episodeId] !== cutId ? { ...opened.cuts, [episodeId]: cutId } : opened.cuts
  const isOpen = opened.episode === episodeId && cuts === opened.cuts
  const next = !isOpen && { opened: { episode: episodeId, cuts } }
  visit(store, { workspace, ...(shot && { shot }), ...next, ...(edit && { seek: target }) }, arrived)
  return true
}

/** A tool's ledger can name either a canvas card or a record of the film. */
export function showAgentNode(store: Store, node: string): void {
  const { opened, rev } = store.state
  const place = filmPlace(node)
  if (!place) {
    visit(store, { card: node })
    return
  }
  const { episode, item, type } = place
  if (!episode) return
  if (type === 'cut' && item) {
    showCut(store, { episodeId: episode, cutId: item, frame: 0, rev })
    return
  }
  if (type !== 'story' && type !== 'shot') return
  const next = opened.episode !== episode && { opened: { ...opened, episode } }
  visit(store, { ...(type === 'shot' ? { workspace: 'board', shot: item } : { workspace: 'script' }), ...next })
}

/** Whether there is that version to show. `arrived` follows once it shows, which the page may ask about first. */
export function showCutStep(store: Store, target: CutTarget, arrived?: () => void): boolean {
  if (showCut(store, target, arrived)) return true
  toast('这个剪辑版本已不存在')
  return false
}

const cameraKeys = new Set([
  'fitAll',
  'fitSelection',
  'zoomReset',
  'zoomIn',
  'zoomOut',
  'nextGroup',
  'previousGroup',
  'back',
  'forward',
  'savedView',
])

function movingCamera(e: KeyboardEvent, s: State) {
  const context = whenContext(s.focus, {
    downloads: !!s.downloads.downloads.length,
    scopes: s.principal.scopes,
    others: s.clients.length > 1,
  })
  const binding = matchKey(e, context, withKeys(keymapOf(s.contributions.entries), s.preferences.keys))
  return binding?.plugin === APP && cameraKeys.has(binding.command)
}

/** Navigation can also come from a menu or shortcut. Scrubbing and camera gestures happen locally, outside the store. */
function yieldToPerson(store: Store, turn: string) {
  let last = store.state
  const release = () => {
    if (store.state.agentManual !== turn) store.set({ agentManual: turn, agentSeek: null })
  }
  const stop = store.subscribe(() => {
    const before = last
    const now = (last = store.state)
    if (visiting.has(store) || now.documentId !== before.documentId) return
    if (
      before.workspace !== now.workspace ||
      // The board's arrows and strip change the shot in place. A tool's own visit was excluded above.
      (now.workspace === 'board' && before.focusShot !== now.focusShot) ||
      before.home !== now.home ||
      before.place.place !== now.place.place ||
      before.opened !== now.opened
    )
      release()
  })
  const hand = (e: Event) => {
    const el = e.target
    if (!(el instanceof Element) || el.closest('.ask-panel, .film-agent-changes, .film-agent-decisions, :disabled')) return
    if (e.type === 'input') return release()
    if (e.type === 'wheel') {
      if (el.closest('.film-timeline-scroll') || (el.closest('.canvas') && !el.closest(OWN_WHEEL) && e.defaultPrevented)) release()
      return
    }
    if (
      el.closest(
        '.film-timeline, .film-transport, .film-monitor-wrap, .film-alert, .story-shot, .board-strip, .minimap-map, .zoom-cluster',
      ) ||
      (el.closest('.canvas') && !el.closest(OWN_WHEEL))
    )
      release()
  }
  const keys = (e: KeyboardEvent) => {
    if (
      e.defaultPrevented ||
      e.isComposing ||
      !(e.target instanceof Element) ||
      e.target.closest(
        '.ask-panel, input, textarea, select, [contenteditable=true], [role=dialog], .film-agent-changes, .film-agent-decisions',
      )
    )
      return
    const s = store.state
    if (
      s.workspace === 'edit' &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      /^(Arrow(Left|Right|Up|Down)|Home|End|Delete|Backspace|[ jklioc]|\[|\])$/i.test(e.key)
    )
      release()
    if (s.workspace === 'canvas' && movingCamera(e, s)) release()
  }
  document.addEventListener('input', hand, true)
  document.addEventListener('pointerdown', hand, true)
  document.addEventListener('click', hand, true)
  // Let the canvas claim the wheel first: a scrollable field keeps its own wheel gestures.
  document.addEventListener('wheel', hand)
  window.addEventListener('keydown', keys, true)
  return () => {
    stop()
    document.removeEventListener('input', hand, true)
    document.removeEventListener('pointerdown', hand, true)
    document.removeEventListener('click', hand, true)
    document.removeEventListener('wheel', hand)
    window.removeEventListener('keydown', keys, true)
  }
}

/**
 * Follow each visit once, not every status or cost update. A fast tool can finish before the run is ever drawn,
 * and the receipt and the document arrive on separate channels. Never replay a previous page's receipt on load.
 */
export function useAgentFollow(store: Store): void {
  const current = useStore(
    store,
    (s) => pageTurn(s) ?? s.agent?.receipts.find((r) => r.client === client && r.turn === s.agentPrompts[0]?.turn && !r.undone),
  )
  const turn = current?.turn
  const stopped = current && ('outcome' in current ? current.outcome === 'aborted' : current.stopping)
  const entry = useStore(store, () => deskFor(store, current))
  const step = followStep(current, entry)
  const manual = useStore(store, (s) => s.agentManual === turn)
  const ready = useStore(
    store,
    (s) =>
      !!step &&
      !stopped &&
      s.rev >= step.rev &&
      s.online &&
      !s.home &&
      !s.exportDialog &&
      !s.agentSending &&
      !s.question &&
      !recommendationOf(s) &&
      s.place.place === 'canvas' &&
      holds(s, 'edit'),
  )
  const shown = useRef<{ turn: string; index: number | string } | null>(null)
  const following = current && !stopped && ('status' in current || (step && !ready))
  useLayoutEffect(() => {
    if (turn && following && !manual) return yieldToPerson(store, turn)
  }, [store, turn, following, manual])
  useLayoutEffect(() => {
    if (manual) {
      shown.current = null
      return
    }
    if (!ready || !turn || !step) return
    // Later inspection progress can still point at the same clip in the same revision.
    const index = directed(step) ? step.index : `cut:${step.rev}`
    if (shown.current?.turn === turn && shown.current.index === index) return
    if (followBlocked(store.state, turn)) {
      store.set({ agentManual: turn, agentSeek: null })
      return
    }
    shown.current = { turn, index }
    if ('node' in step) {
      if (store.state.doc.nodes[step.node]) showAgentNode(store, step.node)
    } else showCut(store, step)
  }, [store, ready, manual, turn, step])
}
