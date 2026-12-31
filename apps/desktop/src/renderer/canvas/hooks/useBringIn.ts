import type { ProjectDocument } from '@picreation/core'
import { cardTitle, readImage, shownResult, type Recipe, type Role } from '@picreation/kernel/shared/image'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import * as act from '../../actions'
import { duration } from '../../motion'
import { canDragOut, dragOut, prepareDragOut } from '../../shell'
import { sparkleOutline } from '../../sparkle'
import { holds, useStore, type Store } from '../../store'
import { toast } from '../../toast'
import { ASK_TO_EDIT } from '../../ui/labels'
import { toWorld, type Point, type Rect } from '../camera'
import { bounds, bringInto, intersects, pictureFootprint, TOOLBAR_EDGE } from '../geometry'
import { EDITOR_TYPE, incoming, MODEL_TYPE, type Incoming } from '../incoming'
import type { Dropping, Picture } from '../layers/NodesLayer'
import type { View } from '../view'
import type { useInputChoice } from '../InputChoice'
import { DRAFT, type DraftState } from './useDraft'
import type { PictureDrop, Sockets } from './useLinking'

/**
 * Room, in screen pixels, kept at the window's edges for pictures brought in, which are measured with their bar
 * (`pictureFootprint`). At the left and the top it is the tool rail's (TOOLBAR_EDGE), which would hide a card's ports,
 * and below the project's pill, which would hide its title.
 */
const IN_VIEW = { left: TOOLBAR_EDGE.left, top: TOOLBAR_EDGE.top, side: 40 }

interface Bring {
  store: Store
  view: View
  doc: ProjectDocument
  items: readonly Picture[]
  byId: ReadonlyMap<string, Picture>
  /** The one selected picture, if what is selected is one picture: the one a window on a server gets ready to drag out. */
  solo: string | null
  rootRef: RefObject<HTMLDivElement | null>
  /** The picture being edited, the pictures being compared and the picture being written, each null when there is none. */
  editingRef: RefObject<unknown>
  comparingRef: RefObject<unknown>
  draftRef: RefObject<act.Draft | null>
  ghost: Rect | null
  feedDraft(from: string, role: Role): void
  chooseInput: ReturnType<typeof useInputChoice>['request']
  selectLater: DraftState['selectLater']
  /** A picture is open or edited, or pictures are compared: what waits for its picture shows once the canvas does. */
  elsewhere: boolean
  /** Starts a new picture at `at` with `recipe`. */
  draft(at: Point, recipe: Recipe): void
  /** Starts a new picture at exactly `at`, without moving it clear of another card. */
  draftExact(at: Point, recipe: Recipe): void
  socketUnder: Sockets['socketUnder']
  local(e: { clientX: number; clientY: number }): Point
}

export interface BringIn {
  /**
   * Brings in what a paste or a drop holds, at `at` in the world: pictures, a recipe file, or a model or words for a
   * new picture. Pictures feed port `into`, or the port `at` lies over when not given.
   */
  bringIn(what: Incoming, at: Point, into?: PictureDrop): void
  /**
   * The part of the world in the window, short of its edges and, unless `placing`, of the room a bar takes under a
   * picture: where what is brought in or added goes, its card measured with that bar, when there is room.
   */
  inView(): Rect
  /** Pasting or dropping does nothing while a picture is open, edited or compared, or a new one is being written. */
  busyElsewhere(): boolean
  /** While something is dragged over the canvas: the glow where it will land, and the picture it would feed, if any. */
  dropping: Dropping | null
  /** The files being brought in whose pictures the document does not have yet, for their cards. */
  arriving: readonly act.Arriving[]
  /** For the canvas: dropping onto it, and dragging a picture's file out of it. */
  handlers: {
    onDragStart(e: React.DragEvent): void
    onDragOver(e: React.DragEvent): void
    onDragEnter(): void
    onDragLeave(): void
    onDrop(e: React.DragEvent): void
  }
  /** On an Alt press on a picture that has a file, makes its card draggable for this press; whether it did. */
  armDragOut(e: React.PointerEvent): boolean
  /** Ends the press that made a card draggable. */
  releaseDragSource(): void
}

/** Pictures, recipes and words brought in by a paste or a drop, and pictures dragged out to other apps. */
export function useBringIn(b: Bring): BringIn {
  const { store, view, doc, items, byId, solo, rootRef, editingRef, comparingRef, draftRef, selectLater, draft, socketUnder, local } = b

  const inView = useCallback((): Rect => {
    const { camera: c, viewport: v } = view
    const top = toWorld(c, { x: IN_VIEW.left, y: IN_VIEW.top })
    return { ...top, w: (v.w - IN_VIEW.left - IN_VIEW.side) / c.z, h: (v.h - IN_VIEW.top - IN_VIEW.side) / c.z }
  }, [view])

  const busyElsewhere = (target?: string) =>
    !!(view.open || editingRef.current || comparingRef.current || (draftRef.current && target !== DRAFT))

  /**
   * Brings `cards` in sight, measured as they were placed: titles and bars too, in the same room. Those that found no
   * place in it bring the camera along, so nothing is brought in unseen.
   */
  const follow = useCallback(
    (cards: readonly Rect[]) => {
      const box = bounds(cards.map(pictureFootprint))
      const moved = box && bringInto(box, inView(), view.camera)
      if (moved) view.glide(moved, 360)
    },
    [inView, view],
  )
  /** Has `cards`, found on the page, rise into place one after another with a little starlight. */
  const rise = useCallback(
    (cards: readonly string[]) => {
      const ms = duration('develop', 560)
      if (!ms) return
      cards.forEach((card, i) => {
        const pile = rootRef.current?.querySelector(card)
        if (!pile) return
        const delay = Math.min(i, 8) * 70
        pile.animate(
          [
            { opacity: 0, transform: 'translateY(18px) scale(0.92)' },
            { opacity: 1, transform: 'none' },
          ],
          { duration: ms, delay, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'backwards' },
        )
        setTimeout(
          () => {
            const box = pile.getBoundingClientRect()
            sparkleOutline({ x: box.x, y: box.y, w: box.width, h: box.height }, 12)
          },
          delay + ms * 0.4,
        )
      })
    },
    [rootRef],
  )

  /**
   * Pictures that appear while something is pasted, or that it said it made, rise as they first show, before the
   * browser paints them.
   */
  const bringing = useRef(0)
  const awaited = useRef(new Set<string>())
  const known = useRef<Set<string> | null>(null)
  useLayoutEffect(() => {
    const ids = new Set(items.map((i) => i.node.id))
    const before = known.current
    known.current = ids
    if (!before) return
    const arrived = [...ids].filter((id) => !before.has(id) && (bringing.current > 0 || awaited.current.has(id)))
    follow(arrived.flatMap((id) => byId.get(id)?.rect ?? []))
    for (const id of arrived) awaited.current.delete(id)
    // The picture being edited, or a card (NodeCard).
    rise(arrived.map((id) => `[data-node="${CSS.escape(id)}"] :is(.pile, .card2d-stack)`))
  }, [items, byId, follow, rise])

  /** Waits for what a paste made, animates it in as it shows, and selects it. */
  const arrive = async (made: Promise<string[]>) => {
    const select = selectLater()
    bringing.current++
    try {
      const ids = await made
      for (const id of ids) if (!known.current?.has(id)) awaited.current.add(id)
      select(ids)
    } finally {
      bringing.current--
    }
  }

  const sent = useStore(store, (s) => s.arriving)
  const { elsewhere } = b
  const arriving = useMemo(
    () => (elsewhere ? [] : sent.filter((a) => !(a.asked && act.picturesAt(doc, a.rect).length))),
    [sent, doc, elsewhere],
  )
  // One whose picture stands there though the kernel's answer was lost came in after all.
  useEffect(() => {
    for (const a of sent) if (a.asked && a.notMade && act.picturesAt(doc, a.rect).length) act.giveUp(store, a.key)
  }, [store, sent, doc])
  /**
   * The files shown so far, by whether their shape was known. The card of one rises as it is dropped, and its picture
   * then stands in the card's place as if it had been there; a card that takes its picture's shape stays in sight.
   */
  const shown = useRef<Map<string, boolean> | null>(null)
  useLayoutEffect(() => {
    const before = shown.current
    shown.current = new Map([...(before ?? []), ...arriving.map((a) => [a.key, !!a.shape] as const)])
    if (!before) return
    follow(arriving.filter((a) => before.get(a.key) !== !!a.shape).map((a) => a.rect))
    rise(arriving.filter((a) => !before.has(a.key)).map((a) => `[data-arriving="${a.key}"] .card2d-stack`))
  }, [arriving, follow, rise])

  const modelDrop = (at: Point, dimensions: Pick<Recipe, 'width' | 'height'>) => {
    const size = { w: act.NODE_SIZE, h: (act.NODE_SIZE * dimensions.height) / dimensions.width }
    const rect = { x: at.x - size.w / 2, y: at.y - size.h / 2, ...size }
    const invalid = act.allRects(store).some((other) => intersects(pictureFootprint(rect), pictureFootprint(other)))
    return { rect, invalid }
  }

  const landing = (into: PictureDrop) => ({ into: into.node, role: into.zone, ...(into.node === DRAFT && b.ghost && { draft: b.ghost }) })
  const bringIn = (what: Incoming, at: Point, into = socketUnder(at), exactModel = false) => {
    if (what.kind === 'copied') void arrive(act.paste(store, what.copied, at, inView()))
    else if (what.kind === 'project') void act.projects.importFile(what.file).catch(act.failed)
    else if (what.kind === 'recipes') void arrive(act.pasteRecipes(store, what.text, at))
    else if (what.kind === 'pictures') {
      if (!into) {
        const select = (made: Promise<string[]>) => void made.then(selectLater())
        return select(act.importPictures(store, what.sources, { at }, inView(), select))
      }
      b.chooseInput({ ...into, count: what.sources.length }, (role) => {
        if (role === 'prompt') return
        const target = landing({ ...into, zone: role })
        const current = draftRef.current
        const take = (made: Promise<string[]>) => {
          if (!target.draft || !current) return void made.then(selectLater())
          void made.then((ids) => {
            // A slow import can outlive the draft, or its inputs may have changed while the files were read.
            const active = draftRef.current
            if (active?.at === current.at && active.inputs === current.inputs && active.recipe.model === current.recipe.model) {
              for (const id of ids) b.feedDraft(id, role)
            } else if (ids.length) toast('草稿已更改，图片已导入')
          })
        }
        take(act.importPictures(store, what.sources, target, inView(), take))
      })
    } else if (what.kind === 'model') {
      const recipe = act.modelRecipe(store, what.model)
      if (exactModel) {
        if (!modelDrop(at, recipe).invalid) b.draftExact(at, recipe)
      } else draft(at, recipe)
    } else draft(at, act.newRecipe(store, what.text))
  }

  const [dropping, setDropping] = useState<Dropping | null>(null)
  const onDragOver = (e: React.DragEvent) => {
    e.preventDefault()
    const { items: dragged, types } = e.dataTransfer
    const files = [...dragged].filter((i) => i.kind === 'file').length
    const editor = types.includes(EDITOR_TYPE)
    const model = editor || types.includes(MODEL_TYPE)
    const count = files || (model || ['text/uri-list', 'text/html', 'text/plain'].some((t) => types.includes(t)) ? 1 : 0)
    const world = toWorld(view.camera, local(e))
    const into = model ? null : socketUnder(world, e.clientX, e.clientY)
    if (busyElsewhere(into?.node) || !count) {
      e.dataTransfer.dropEffect = 'none'
      if (dropping) setDropping(null)
      return
    }
    e.dataTransfer.dropEffect = 'copy'
    // A page that may only look lets the drop come, to say why it brings nothing in, and shows nowhere it would land.
    if (!holds(store.state, 'edit')) {
      if (dropping) setDropping(null)
      return
    }
    if (model) {
      // Drag data is protected until drop, so use the new-picture dimensions that every model starts from here.
      const { width, height } = store.state.settings
      const { rect, invalid: taken } = modelDrop(world, { width, height })
      const invalid: Dropping['invalid'] = editor ? '只能编辑图片' : taken ? '已有卡片' : undefined
      if (invalid) e.dataTransfer.dropEffect = 'none'
      const next = { rects: [rect], into: null, model: true, ...(invalid && { invalid }) }
      if (JSON.stringify(next) !== JSON.stringify(dropping)) setDropping(next)
      return
    }
    // The sizes are not known until the pictures are read; most pictures are wider than tall.
    const size = { w: act.NODE_SIZE, h: act.NODE_SIZE * 0.75 }
    const sizes = Array.from({ length: Math.min(count, 24) }, () => size)
    const places = act.placeIncoming(store, sizes, into ? landing(into) : { at: world }, inView())
    const next = { rects: places.map((p) => ({ ...p, ...size })), into }
    if (JSON.stringify(next) !== JSON.stringify(dropping)) setDropping(next)
  }
  // Entering a picture leaves the canvas under it, so the drag has left only when every enter has had its leave.
  const dragDepth = useRef(0)
  const onDragEnter = () => void dragDepth.current++
  const onDragLeave = () => {
    dragDepth.current = Math.max(0, dragDepth.current - 1)
    if (!dragDepth.current) setDropping(null)
  }
  const onDrop = (e: React.DragEvent) => {
    e.preventDefault()
    dragDepth.current = 0
    setDropping(null)
    const data = e.dataTransfer
    const what = incoming([...data.files], (type) => data.getData(type))
    const at = toWorld(view.camera, local(e))
    const into = what?.kind === 'pictures' ? socketUnder(at, e.clientX, e.clientY) : null
    if (what && !busyElsewhere(into?.node)) {
      // A project file comes in as a project of its own and leaves this one as it is, so a page that may open projects
      // (`own`) brings it in where it only looks. One that may edit but not open projects is refused by the kernel in its
      // words; one that may do neither is told it only looks, as for anything else.
      if (holds(store.state, 'edit') || (what.kind === 'project' && holds(store.state, 'own')))
        bringIn(what, at, into, what.kind === 'model')
      else toast(ASK_TO_EDIT)
    }
  }

  /**
   * Alt + drag on a picture drags its file out of the window, to the desktop or another app; a plain drag still moves
   * it. Only the desktop app can hand the system a file, and a window on a server only one it fetched before: the
   * picture selected alone. The card becomes draggable for that one press.
   */
  const soloPicture = solo ? readImage(doc.nodes[solo]) : null
  const soloAsset = soloPicture && shownResult(soloPicture)?.asset
  const soloName = soloPicture ? cardTitle(doc, soloPicture) : undefined
  useEffect(() => {
    if (soloAsset && soloName !== undefined) prepareDragOut(soloAsset, soloName).catch(act.failed)
  }, [soloAsset, soloName])
  const dragSource = useRef<HTMLElement | null>(null)
  const releaseDragSource = () => {
    if (dragSource.current) dragSource.current.draggable = false
    dragSource.current = null
  }
  const armDragOut = (e: React.PointerEvent) => {
    if (!(e.altKey && e.button === 0 && !view.open && !editingRef.current)) return false
    const target = e.target as Element
    const card = target.closest('[data-node] :is(.card, .card2d-box)')
    const id = target.closest('[data-node]')?.getAttribute('data-node')
    const p = id ? readImage(doc.nodes[id]) : null
    const shown = p && shownResult(p)
    if (!(card instanceof HTMLElement && p && shown && canDragOut(shown.asset, cardTitle(doc, p)))) return false
    card.draggable = true
    dragSource.current = card
    return true
  }
  const onDragStart = (e: React.DragEvent) => {
    const source = dragSource.current
    if (!source || !(e.target instanceof Node) || !source.contains(e.target)) return
    const id = source.closest('[data-node]')?.getAttribute('data-node')
    releaseDragSource()
    // The system's own drag takes over, with the file; the page's would carry only a picture of the card.
    e.preventDefault()
    const p = id ? readImage(doc.nodes[id]) : null
    const shown = p && shownResult(p)
    if (p && shown) dragOut(store.state.project.dir, shown.asset, cardTitle(doc, p)).catch(act.failed)
  }

  return {
    bringIn,
    inView,
    busyElsewhere,
    dropping,
    arriving,
    handlers: { onDragStart, onDragOver, onDragEnter, onDragLeave, onDrop },
    armDragOut,
    releaseDragSource,
  }
}
