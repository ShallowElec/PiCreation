import type { ProjectDocument } from '@picreation/core'
import type { BackendInfo } from '@picreation/kernel/shared/api'
import { useEffect, useLayoutEffect, useMemo } from 'react'
import { motionOff } from '../../motion'
import { toWorld } from '../camera'
import type { View } from '../view'
import { invalidWires, lines, type Wires } from '../wires'
import type { Opened } from './useAdding'
import type { useCanvasLayout } from './useCanvasLayout'
import { DRAFT, type DraftState } from './useDraft'
import type { GestureState } from './usePointerGestures'
import type { PositionGlide } from './usePositionGlide'
import { NOTHING, type Scene } from './useScene'

interface Wiring extends Pick<DraftState, 'draft' | 'making' | 'ghost'> {
  wires: Wires
  view: View
  scene: Scene
  placed: PositionGlide
  obstacles: ReturnType<typeof useCanvasLayout>['obstacles']
  gestures: GestureState
  opened: Opened | null
  wire: string | null
  shown: boolean
  pickDoc: ProjectDocument
  backend: BackendInfo
  running: ReadonlySet<string>
  quiet: boolean
}

/** The document supplies the connections; the glide and the current press supply their positions at paint time. */
export function useCanvasWires(input: Wiring) {
  const { wires, view, scene, placed, obstacles, gestures, opened, wire, shown, pickDoc, backend, draft, making, ghost } = input
  const { running, quiet } = input
  const { doc, hidden, frames, membersOfFrame, byId, selected } = scene
  const { rectOf, restOf } = placed
  const { gestureRef, subscribe } = gestures
  // A wire being drawn moves outside React; the ground draws it again with every move.
  useEffect(() => subscribe(() => gestureRef.current?.kind === 'link' && wires.changed()), [subscribe, gestureRef, wires])

  const edges = useMemo(
    () => (shown ? lines(doc, hidden, restOf, draft ? [draft, ...making] : making) : []),
    [shown, doc, hidden, restOf, draft, making],
  )
  const invalid = useMemo(() => invalidWires(pickDoc, backend), [pickDoc, backend])
  const grids = useMemo(
    () => new Map(frames.filter((f) => !f.f.collapsed).map((f) => [f.node.id, membersOfFrame(f.node.id).filter((id) => byId.has(id))])),
    [frames, membersOfFrame, byId],
  )
  // A panel or a card can move without a document edit. Pick up its measurements after each committed layout.
  useLayoutEffect(() => {
    const springs = !motionOff()
    const wireRectOf = (id: string) => (id === DRAFT ? ghost : rectOf(id))
    wires.set({
      invalid,
      lines: edges,
      grids,
      selected,
      wire,
      // A line dropped on empty canvas stays drawn to the add panel until it adds a picture or closes.
      drawing: () =>
        gestureRef.current?.kind === 'link'
          ? gestureRef.current
          : opened?.kind === 'add' && opened.from.from === 'output' && !opened.by
            ? { from: opened.from.node, at: toWorld(view.camera, opened.at), target: null, zone: 'reference' }
            : null,
      tierOf: view.tiers.of,
      flowing: quiet || !springs ? NOTHING : running,
      springs,
      rectOf: wireRectOf,
      boxOf: (id) => obstacles.routedAs(id, wireRectOf(id), true),
      cardsIn: obstacles.cardsIn,
      framesIn: obstacles.framesIn,
      chrome: obstacles.chrome(),
    })
  })
}
