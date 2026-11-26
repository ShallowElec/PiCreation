import { readImage } from '@picreation/kernel/shared/image'
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react'
import * as act from '../../actions'
import { api } from '../../bridge'
import type { Store } from '../../store'
import { clampZoom, type Camera } from '../camera'
import { besides } from '../geometry'
import type { NodeActions } from '../ImageNode'
import type { Picture } from '../layers/NodesLayer'
import type { View } from '../view'
import type { DraftState } from './useDraft'

/** Room, in px, the editing layer keeps for its timeline below the picture and the step's settings beside it. */
const EDIT_BOTTOM = 150
const EDIT_SIDE = 380

/**
 * The picture being edited on its own (the third layer), the step chosen on its timeline, and where the camera was
 * before it pushed in, to go back to.
 */
interface Editing {
  node: string
  step: string | null
  back: Camera
}

interface EditingState {
  editing: Editing | null
  /** The same, for handlers that run before React renders again. */
  editingRef: RefObject<Editing | null>
  setEditing: Dispatch<SetStateAction<Editing | null>>
}

/**
 * The picture being edited. Kept apart from the verbs that open it, since what the canvas draws depends on it, and the
 * verbs in turn on what is drawn.
 */
export function useEditing(): EditingState {
  const [editing, setEditing] = useState<Editing | null>(null)
  const editingRef = useRef(editing)
  editingRef.current = editing
  return { editing, editingRef, setEditing }
}

interface EditMode {
  store: Store
  view: View
  state: EditingState
  rootRef: RefObject<HTMLDivElement | null>
  /** The pictures as last rendered, for handlers that run before React renders again. */
  itemsRef: RefObject<ReadonlyMap<string, Picture>>
  items: readonly Picture[]
  byId: ReadonlyMap<string, Picture>
  /** The one selected picture, if what is selected is one picture. */
  solo: string | null
  /** A new picture is being written. */
  drafting: boolean
  /** No press is going on. */
  still: boolean
  setSelection(ids: ReadonlySet<string>): void
  startDraft: DraftState['startDraft']
}

/** What a picture can be asked to do from its card and its bar: run, vary, open its depth, be edited or drawn from. */
export function useEditMode(m: EditMode) {
  const { store, view, state, rootRef, itemsRef, items, byId, solo, drafting, still, setSelection, startDraft } = m
  const { editingRef, setEditing } = state

  const actions: NodeActions = useMemo(
    () => ({
      run: (id) => void act.run(store, [id]),
      cancel: (id) => void api.cancel(id),
    }),
    [store],
  )
  const variant = useCallback(
    (id: string) => void act.createVariant(store, id).then((created) => created && setSelection(new Set([created]))),
    [store, setSelection],
  )
  /** With the 3D view off, the detail tab open in a picture's bar; it closes when another picture is selected. */
  const [details, setDetails] = useState<{ id: string; tab: number | null }>({ id: '', tab: null })
  const openDepth = useCallback(
    (id: string) => {
      if (!readImage(store.state.doc.nodes[id])?.recipe) return
      if (store.state.preferences.depthView) view.openDepth(id, 1)
      else setDetails((d) => ({ id, tab: d.id === id ? (d.tab ?? 1) : 1 }))
    },
    [store, view],
  )
  /** Pushes the camera into picture `id` until it fills the window above the timeline, and opens its timeline. */
  const enterEdit = useCallback(
    (id: string) => {
      const rect = itemsRef.current.get(id)?.rect
      if (!rect) return
      const { w, h } = view.viewport
      // Centred, with the room the step's settings take on the right kept on the left too, so the picture never moves
      // when a step is chosen and stays the middle of the window.
      const area = { x: EDIT_SIDE, y: 40, w: w - 2 * EDIT_SIDE, h: h - EDIT_BOTTOM - 72 }
      const z = clampZoom(Math.min(area.w / rect.w, area.h / rect.h))
      setSelection(new Set([id]))
      setEditing({ node: id, step: null, back: view.camera })
      view.glide({ x: area.x + area.w / 2 - (rect.x + rect.w / 2) * z, y: area.y + area.h / 2 - (rect.y + rect.h / 2) * z, z }, 420)
    },
    [view, itemsRef, setSelection, setEditing],
  )
  const exitEdit = useCallback(() => {
    const e = editingRef.current
    if (!e) return
    setEditing(null)
    view.glide(e.back, 420)
  }, [view, editingRef, setEditing])
  /** Shows the edited picture as it is after `step` of its timeline; null for the latest. */
  const chooseStep = useCallback((step: string | null) => setEditing((e) => (e ? { ...e, step } : e)), [setEditing])

  /** A new picture beside `id`, with `id` as its reference. */
  const drawFrom = useCallback(
    (id: string) => {
      const item = byId.get(id)
      if (!item) return
      const recipe = act.newRecipe(store)
      const size = { w: act.NODE_SIZE, h: (act.NODE_SIZE * recipe.height) / recipe.width }
      const at = besides(
        item.rect,
        size,
        items.map((i) => i.rect),
      )
      startDraft({ x: at.x + size.w / 2, y: at.y + size.h / 2 }, [{ from: id, role: 'reference' }], recipe)
    },
    [byId, items, store, startDraft],
  )

  // A bar that opens partly off screen, or under the corner buttons, brings the camera along until it is all in sight.
  // Only once per opening, or per detail tab unfolded in it: the bar shows when the press that selected the picture
  // ends, and later pans are the user's. A bar taller than the window keeps its top in sight.
  const barChecked = useRef<string | null>(null)
  useLayoutEffect(() => {
    const key = drafting ? 'draft' : solo === null ? null : `${solo}:${details.id === solo ? details.tab : null}`
    if (key === null) barChecked.current = null
    if (barChecked.current === key) return
    const bar = rootRef.current?.querySelector('.bar')?.getBoundingClientRect()
    if (!bar) return
    barChecked.current = key
    const { w, h } = view.viewport
    const margin = { side: 24, bottom: 64 }
    const dx = Math.max(0, bar.right - (w - margin.side)) || Math.min(0, bar.left - margin.side)
    // The minimap holds the bottom-right corner: a bar that reaches over it stops above it.
    const map = rootRef.current?.querySelector('.minimap')?.getBoundingClientRect()
    const floor = map && bar.right - dx > map.left ? map.top - 12 : h - margin.bottom
    const dy = Math.min(Math.max(0, bar.bottom - floor), Math.max(0, bar.top - margin.side))
    if (dx || dy) view.glide({ ...view.camera, x: view.camera.x - dx, y: view.camera.y - dy }, 240)
  }, [solo, drafting, still, view, details, rootRef])

  return { actions, variant, details, setDetails, openDepth, enterEdit, exitEdit, chooseStep, drawFrom }
}
