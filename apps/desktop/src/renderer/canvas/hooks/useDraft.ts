import type { RunState } from '@picreation/kernel/shared/api'
import { inputEdges, readImage } from '@picreation/kernel/shared/image'
import { useCallback, useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react'
import * as act from '../../actions'
import { covered } from '../../modal'
import type { Store } from '../../store'
import { toast } from '../../toast'
import { settle, type Awaiting } from '../awaiting'
import type { Point, Rect } from '../camera'
import { clearSpot } from '../geometry'
import type { Picture } from '../layers/NodesLayer'
import { choosePlace, lacksOf, runOrFix } from '../CardControls'
import { othersOf } from '../RecipeBar'
import { NOTHING } from './useScene'

const draftSize = (recipe: act.Draft['recipe']) => ({ w: act.NODE_SIZE, h: (act.NODE_SIZE * recipe.height) / recipe.width })

const draftRect = (d: act.Draft): Rect => {
  const { w, h } = draftSize(d.recipe)
  return { x: d.at.x - w / 2, y: d.at.y - h / 2, w, h }
}

interface Drafting {
  store: Store
  runs: ReadonlyMap<string, RunState>
  byId: ReadonlyMap<string, Picture>
  selection: ReadonlySet<string>
  setSelection(ids: ReadonlySet<string>): void
  /** A picture is open or edited, or pictures are compared: pictures made with several models stop waiting. */
  elsewhere: boolean
  /** Compares pictures side by side. */
  compare(ids: string[]): void
}

export interface DraftState {
  /** The new picture being written, before it is made. */
  draft: act.Draft | null
  /** The same, for handlers that run right after a field's blur has changed it, before React renders again. */
  draftRef: RefObject<act.Draft | null>
  /**
   * Selects `ids`. Everything on the canvas selects through this, so that a picture made a moment later does not take
   * the selection back from what was selected meanwhile.
   */
  setSelection(ids: ReadonlySet<string>): void
  /** Where the draft is drawn in the world; null without one. */
  ghost: Rect | null
  changeDraft(update: (d: act.Draft) => act.Draft): void
  cancelDraft(): void
  /**
   * Starts a new picture at `at`, or the nearest place there clear of the cards on the canvas, with `inputs`, from a
   * fresh recipe unless given one, feeding the picture `feeds` names once made, and selects nothing.
   */
  startDraft(at: Point, inputs?: act.Draft['inputs'], recipe?: act.Draft['recipe'], feeds?: act.Draft['feeds']): void
  /** Makes the drafted picture. Leaving a draft with words in it keeps them as a picture not run yet; an empty one goes. */
  finishDraft(start: boolean, others?: act.ModelPick[]): Promise<void>
  /**
   * The other models picked in a picture's bar to make its recipe with too, by picture; kept here, since the bar goes
   * away while the picture is dragged or the canvas moves.
   */
  picks: Record<string, act.ModelPick[]>
  setPicks: Dispatch<SetStateAction<Record<string, act.ModelPick[]>>>
  /**
   * Makes picture `id` with its own model and with each of `others`, each into a picture of its own, and selects them.
   * A picture's picks are spent once it runs with them.
   */
  runModels(id: string, others: act.ModelPick[]): Promise<void>
  /**
   * Runs picture `id` as its run button does, Ctrl+Enter too: with the other models picked in its bar, when it has any,
   * or to what fixes what keeps it from running (`runOrFix`). One already queued or under way is not queued again, and
   * says so.
   */
  runPicture(id: string): void
}

/** The new picture being written, and pictures made from one recipe with several models until they are compared. */
export function useDraft({ store, runs, byId, selection, setSelection, elsewhere, compare }: Drafting): DraftState {
  const [draft, setDraftState] = useState<act.Draft | null>(null)
  const draftRef = useRef<act.Draft | null>(null)
  const setDraft = useCallback((next: act.Draft | null) => {
    draftRef.current = next
    setDraftState(next)
  }, [])
  const changeDraft = useCallback(
    (update: (d: act.Draft) => act.Draft) => {
      if (draftRef.current) setDraft(update(draftRef.current))
    },
    [setDraft],
  )
  /** The pictures a recipe is being made into with several models, until they are compared or the user moves on. */
  const [awaiting, setAwaiting] = useState<Awaiting | null>(null)
  const [picks, setPicks] = useState<Record<string, act.ModelPick[]>>({})
  // Counts the drafts started and the selections made. What is made comes back from the kernel a moment after it is
  // asked for; by then the person may have started another draft or selected something else, which it must not undo.
  // Counted as the selection is set, not once React renders it: one set when a promise settles, such as a variant's,
  // renders later, and the kernel's answer can come back in between.
  const moves = useRef(0)
  const select = useCallback(
    (ids: ReadonlySet<string>) => {
      moves.current += 1
      setSelection(ids)
    },
    [setSelection],
  )
  /** Selects `ids` unless a draft has started or something was selected since `mark` was read from `moves`. */
  const selectUnmoved = useCallback(
    (mark: number, ids: string[]) => {
      if (moves.current === mark) select(new Set(ids))
    },
    [select],
  )
  const withModels = useCallback(
    async (id: string, others: act.ModelPick[], mark: number) => {
      const before = readImage(store.state.doc.nodes[id])?.results.length ?? 0
      const ids = await act.runWithModels(store, id, others)
      if (!ids.length) {
        // Nothing ran: the picture stays selected with its picks, as a new picture's draft had them, to try again.
        setPicks((p) => ({ ...p, [id]: others }))
        selectUnmoved(mark, [id])
        return
      }
      setPicks((p) => Object.fromEntries(Object.entries(p).filter(([key]) => key !== id)))
      selectUnmoved(mark, ids)
      if (ids.length > 1) setAwaiting({ ids, before: ids.map((i) => (i === id ? before : 0)), seen: new Set() })
    },
    [store, selectUnmoved],
  )
  const runModels = useCallback((id: string, others: act.ModelPick[]) => withModels(id, others, moves.current), [withModels])
  const start = (id: string) => {
    const recipe = readImage(store.state.doc.nodes[id])?.recipe
    const taking = inputEdges(store.state.doc, id).map((e) => e.role)
    const others = recipe ? othersOf(picks[id], recipe, store.state.backend, taking) : []
    if (others.length) void runModels(id, others)
    else void act.run(store, [id])
  }
  const runPicture = (id: string) => {
    const state = runs.get(id)?.state
    if (state === 'queued' || state === 'running') return toast(state === 'queued' ? '已在排队' : '正在生成')
    // The keys open no menu, so what the picture lacks is said; its run button's 缺 N 项 holds what gets each.
    const lacking = () => toast(`缺 ${lacksOf(store.state, id)} 项：补齐后才能生成`)
    runOrFix(store, id, { run: start }, { choose: () => choosePlace(store, id), lacking })
  }
  // A deleted picture's picks go with it.
  useEffect(
    () =>
      setPicks((p) => {
        const kept = Object.entries(p).filter(([id]) => byId.has(id))
        return kept.length === Object.keys(p).length ? p : Object.fromEntries(kept)
      }),
    [byId],
  )
  const finishDraft = useCallback(
    async (start: boolean, others: act.ModelPick[] = []) => {
      // Sends what is still being typed into the draft.
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
      const d = draftRef.current
      if (!d) return
      if (!d.recipe.prompt.trim()) {
        if (start) toast('先输入提示词')
        else setDraft(null)
        return
      }
      setDraft(null)
      const several = start && others.length > 0
      const mark = moves.current
      const id = await act.createPicture(store, d, start && !several)
      if (id && several) await withModels(id, others, mark)
      else if (id) selectUnmoved(mark, [id])
    },
    [store, setDraft, withModels, selectUnmoved],
  )
  const startDraft = useCallback(
    (at: Point, inputs: act.Draft['inputs'] = [], recipe: act.Draft['recipe'] = act.newRecipe(store), feeds?: act.Draft['feeds']) => {
      select(NOTHING)
      setDraft({ at: clearSpot(at, draftSize(recipe), act.allRects(store)), recipe, inputs, ...(feeds && { feeds }) })
    },
    [store, setDraft, select],
  )

  // Pictures made with several models compare side by side once all are done. This runs again whenever a picture is
  // opened, edited or compared or a new one started, and on every run's progress, which is when a panel open over the
  // canvas is seen; any of these while they wait drops them for good, as does selecting something else.
  useEffect(() => {
    if (!awaiting) return
    const now = settle(awaiting, {
      selection,
      runs,
      results: (id) => byId.get(id)?.p.results.length ?? 0,
      elsewhere: elsewhere || !!draft || covered(),
    })
    if (!now) setAwaiting(null)
    else if ('compare' in now) {
      setAwaiting(null)
      compare(now.compare)
    } else if (now.wait !== awaiting) setAwaiting(now.wait)
  }, [awaiting, selection, runs, byId, elsewhere, draft, compare])

  return {
    draft,
    draftRef,
    setSelection: select,
    ghost: draft ? draftRect(draft) : null,
    changeDraft,
    cancelDraft: () => setDraft(null),
    startDraft,
    finishDraft,
    picks,
    setPicks,
    runModels,
    runPicture,
  }
}
