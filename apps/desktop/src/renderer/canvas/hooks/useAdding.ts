import { contributionId } from '@picreation/kernel/shared/appContributions'
import {
  canStartFromPicture,
  modelInputs,
  nodeRect,
  PROMPT,
  readImage,
  storedTextMode,
  withLayout,
  type Role,
} from '@picreation/kernel/shared/image'
import { shotAt } from '@picreation/kernel/shared/shotPlaces'
import { shotRecipe } from '@picreation/kernel/shared/shotRecipe'
import { shotShows } from '@picreation/kernel/shared/shots'
import { readText, TEXT_MODES } from '@picreation/kernel/shared/text'
import { useCallback, useEffect, useState, type RefObject } from 'react'
import * as act from '../../actions'
import { videoDraftIssue } from '../../actions/image'
import { MOD } from '../../labels'
import { goTo } from '../../pages'
import { jump } from '../../places/places'
import { useKeyOf, useMenu } from '../../registry'
import { serverShell } from '../../shell'
import { holds, useStore, type PictureAsked, type State, type Store } from '../../store'
import { toast } from '../../toast'
import type { MenuEntry } from '../AddPanel'
import { type AddFrom, type AddRow } from '../addRows'
import { toScreen, toWorld, type Point, type Rect } from '../camera'
import { cardRect, clearSpot, seenIn } from '../geometry'
import { cardActions, lined, type CardAction, type PictureVerbs, type SelectionVerbs } from '../cardActions'
import { inputRoleChoices } from '../EdgeChip'
import { kindName } from '../editPage'
import { incoming, type Incoming } from '../incoming'
import type { Navigation } from '../navigation'
import type { CanvasKeys } from '../useCanvasKeys'
import type { View } from '../view'
import { joinName, templateJoin } from '../wires'
import type { BringIn } from './useBringIn'
import type { DraftState } from './useDraft'
import { useActionsCheck } from './useCheck'
import type { Scene } from './useScene'

type ShotVideo = NonNullable<State['draftVideo']>

/** What is open over the canvas, at `at` on its screen: the add panel, or the right-click menu of a card or a wire. */
export type Opened =
  /** `world` is where what it adds goes, and `by` the box on screen of what asked for it, which it opens at instead. */
  | { kind: 'add'; at: Point; world: Point; from: AddFrom; by?: Rect; video?: ShotVideo }
  | { kind: 'card'; at: Point; node: string }
  | { kind: 'wire'; at: Point; edge: string }

/** How many rows 最近 keeps. */
const RECENT = 5

interface Adding {
  store: Store
  view: View
  navigation: Navigation
  scene: Scene
  setSelection(ids: ReadonlySet<string>): void
  setEdgeSelected(id: string | null): void
  startDraft: DraftState['startDraft']
  draftRef: DraftState['draftRef']
  drawFrom(id: string): boolean
  imageToVideo(id: string): boolean
  measured(elements: Element[]): Rect[]
  bring: Pick<BringIn, 'bringIn' | 'inView'>
  openPicture(asked: PictureAsked): void
  /** What picture `id` can be made to do, as its toolbar does it, or its right-click menu at `menu` on screen. */
  verbs(id: string, menu?: Point): PictureVerbs
  /** What several pictures selected can be made to do, as the selection bar does it. */
  several: SelectionVerbs
  keys: Pick<CanvasKeys, 'handlers' | 'runCommand'>
  /** The wire under screen point `at`; null when none is. */
  wireAt(at: Point): string | null
  /** Where the next paste event brings things in, for a paste the shell makes (`CanvasKeys.paste`). */
  menuPaste: RefObject<Point | null>
}

/** What the clipboard holds, read as a paste would bring it in: pictures, copied pictures, a recipe or words. */
async function clipboardContents(): Promise<Incoming | null> {
  const files: File[] = []
  const texts = new Map<string, string>()
  for (const item of await navigator.clipboard.read()) {
    for (const type of item.types) {
      const blob = await item.getType(type)
      if (type.startsWith('image/')) files.push(new File([blob], 'pasted', { type }))
      else texts.set(type, await blob.text())
    }
  }
  return incoming(files, (type) => texts.get(type) ?? '')
}

/**
 * Why 粘贴 cannot read the clipboard on this page, where ⌘V still pastes through the paste event; undefined when it can.
 * A page on plain http has no clipboard to read, and a page refused reading it says so when asked. A desktop window on
 * a server, which is refused, has its shell paste instead.
 */
function usePasteBlocker(): string | undefined {
  const readable = !!serverShell || typeof navigator.clipboard?.read === 'function'
  const [refused, setRefused] = useState(false)
  useEffect(() => {
    if (!readable || serverShell) return
    void navigator.permissions.query({ name: 'clipboard-read' as PermissionName }).then(
      (status) => setRefused(status.state === 'denied'),
      // Firefox has no such permission to ask about: it asks the user at the read itself.
      () => undefined,
    )
  }, [readable])
  return readable && !refused ? undefined : `按 ${MOD}V 粘贴`
}

/** Asks for files on this computer and hands over those picked, as a drop of them would; nothing when none is. */
function pickFiles(imagesOnly: boolean, take: (files: File[]) => void) {
  const input = document.createElement('input')
  Object.assign(input, { type: 'file', multiple: true, accept: imagesOnly ? 'image/*' : 'image/*,video/*,.wav,.mp3' })
  input.addEventListener('change', () => take([...(input.files ?? [])]))
  input.click()
}

/**
 * The add panel and right-click menus: where they open, and what each row and entry does. A right-click on
 * a card opens the card's menu, on a wire the wire's, and on empty canvas the add panel with 粘贴 and 全选 at its top.
 */
export function useAdding(a: Adding) {
  const { store, view, navigation, scene, setSelection, startDraft, bring, keys } = a
  const [opened, setOpened] = useState<Opened | null>(null)
  const close = useCallback(() => setOpened(null), [])
  const plugins = useMenu(store, 'context')
  const keyOf = useKeyOf(store)
  const pasteBlocked = usePasteBlocker()
  const check = useActionsCheck(store, opened?.kind === 'card' && scene.selected.size === 1 ? opened.node : undefined)

  /** Opens the add panel at `at` on screen, or by `by`, adding at `world`, or where `at` is when not given. */
  const add = (at: Point, from: AddFrom, world = toWorld(view.camera, at), by?: Rect) => setOpened({ kind: 'add', at, world, from, by })

  /** The same action from a card's toolbar, its menu and the storyboard. Ask only if the chosen model cannot take it. */
  const fromPicture = (id: string, category: 'video' | 'image', from: Element | null, menu?: Point, video?: ShotVideo) => {
    if (!video?.recipe && (category === 'video' ? a.imageToVideo(id) : a.drawFrom(id))) return
    const item = scene.byId.get(id)
    if (!item) {
      if (video) toast('镜头画面已更改，请回到分镜重新选择')
      return
    }
    const { x, y, w, h } = item.rect
    const world = { x: x + w + 160 + act.NODE_SIZE / 2, y: y + h / 2 }
    if (video?.recipe) {
      const { recipe, cast, castOut } = video
      startDraft(world, [{ from: id, role: 'first' }], recipe, { moves: id, cast, castOut, boardChoice: true })
      return
    }
    const at = toScreen(view.camera, { x: x + w, y: y + h / 2 })
    const by = from ? a.measured([from])[0] : menu && { ...menu, w: 0, h: 0 }
    setOpened({ kind: 'add', at, world, from: { from: 'output', node: id, category }, by, video })
  }

  /** A different version can arrive while the canvas opens, or while a model or run location is being chosen. */
  const stillChosen = (video: ShotVideo) => {
    const { card, shot, asset } = video
    const s = store.state
    if (s.home || s.workspace !== 'canvas' || s.place.place !== 'canvas' || !holds(s, 'edit') || s.focusShot !== shot) return false
    const shown = shotShows(s.doc, shot)
    if (!shotAt(s.doc.nodes, shot) || shown?.card !== card || shown.source.kind !== 'image' || shown.source.asset !== asset) {
      toast('镜头画面已更改，请回到分镜重新选择')
      return false
    }
    if (s.selected.size !== 1 || !s.selected.has(card)) return false
    if (a.draftRef.current || (s.awaitingStart && s.awaitingStart.picture === undefined)) {
      toast('先完成或收起当前草稿')
      return false
    }
    if (video.recipe) {
      const issue = videoDraftIssue(s.backend, video)
      if (issue) toast(issue)
      return !issue
    }
    if (!canStartFromPicture(s.backend, 'video')) {
      toast('没有可用的图生视频模型', 6000, { label: '引擎与平台', run: () => jump(store, { place: 'engines' }) })
      return false
    }
    return true
  }
  const requested = useStore(store, (s) => (s.draftVideo && !s.backend.starting ? s.draftVideo : null))
  useEffect(() => {
    if (!requested || store.state.draftVideo !== requested) return
    store.set({ draftVideo: null })
    if (stillChosen(requested)) fromPicture(requested.card, 'video', null, undefined, requested)
  })

  /** A right-click let go at `at` on screen, on `target`. */
  const context = (at: Point, target: Element) => {
    const node = target.closest('[data-node]')?.getAttribute('data-node')
    // A page that may not edit has nothing to do to a wire.
    const edge = node || !holds(store.state, 'edit') ? null : a.wireAt(at)
    if (node) {
      // As in a design tool, the menu acts on what is selected, and a card outside the selection becomes it.
      if (!scene.selected.has(node)) setSelection(new Set([node]))
      setOpened({ kind: 'card', at, node })
    } else if (edge) {
      a.setEdgeSelected(edge)
      setOpened({ kind: 'wire', at, edge })
    } else add(at, { from: 'canvas', menu: true })
  }

  /**
   * Brings in what the clipboard holds at `world`, as ⌘V does where the pointer is. A desktop window on a server may not
   * read the clipboard, so its shell pastes, and the paste event that brings lands at `world`.
   */
  const pasteAt = (world: Point) => {
    if (!serverShell) return void clipboardContents().then((what) => what && bring.bringIn(what, world), act.failed)
    a.menuPaste.current = world
    void serverShell.paste().catch((error: unknown) => {
      a.menuPaste.current = null
      act.failed(error)
    })
  }

  /** Does what row `row` of the panel open `o` does; the row determines the input for a wire dropped on empty canvas. */
  const pick = (o: Extract<Opened, { kind: 'add' }>, row: AddRow) => {
    close()
    if (o.video && !stillChosen(o.video)) return
    if (row.section !== 'top' && row.section !== 'pictures') {
      const recent = store.state.preferences.recentAdds
      act.savePreferences(store, { recentAdds: [row.key, ...recent.filter((k) => k !== row.key)].slice(0, RECENT) })
    }
    const { world, from } = o
    const action = row.action
    // A card added goes in the window as it is when there is room there; else the camera brings it in once it is made.
    let shown: Rect | undefined
    const inView = () => (shown ??= bring.inView())
    const place = async (created: Promise<string | null>, at: Point, size: { w: number; h: number }) => {
      const { here } = store.operation()
      const id = await created
      if (!id || !here()) return
      if (!seenIn({ x: at.x - size.w / 2, y: at.y - size.h / 2, ...size }, inView())) await act.bringIntoSight(store, [id])
      if (here()) setSelection(new Set([id]))
    }
    if (action.do === 'picture') {
      // The panel 图生视频 opens sets its picture in motion whichever input is picked; a wire let go says no such thing.
      const moves = from.from === 'output' && from.category === 'video' ? from.node : undefined
      const { doc, backend } = store.state
      const shot = moves === undefined ? undefined : readImage(doc.nodes[moves])?.shotId
      const fresh = action.model
        ? shotRecipe(doc, shot, act.newRecipe(store, '', { model: action.model, output: action.output }), backend)
        : undefined
      const recipe = fresh && action.role === 'control' ? withLayout(fresh) : fresh
      // Rows reached from an output name their exact input. Never turn a chosen image role into a video's first frame.
      const inputs = from.from === 'output' && action.role ? [{ from: from.node, role: action.role }] : []
      const of = from.from === 'input' ? { feeds: { node: from.node, role: from.role } } : moves === undefined ? undefined : { moves }
      startDraft(world, inputs, recipe, of)
    } else if (action.do === 'frame') {
      // As big as a picture, with room round it, for pictures to be put in: clear of the cards, which it would take in.
      const size = { w: act.NODE_SIZE, h: act.NODE_SIZE }
      const middle = clearSpot(world, size, act.allRects(store), inView())
      const square = { x: middle.x - size.w / 2, y: middle.y - size.h / 2, ...size }
      void place(act.frameOver(store, square), middle, size)
    } else if (action.do === 'text' || action.do === 'note') {
      const words = (action.do === 'text' ? act.createText : act.createNote)(store, world, inView())
      setSelection(new Set([words]))
      store.set({ writeText: words })
    } else if (action.do === 'import') {
      // From an empty port, what is imported feeds it, as a file dropped on the port does.
      const into = from.from === 'input' ? { node: from.node, zone: from.role } : undefined
      pickFiles(!!into, (files) => {
        const what = incoming(files, () => '')
        if (what) bring.bringIn(what, world, into)
      })
    } else if (action.do === 'node') {
      // A node's card is as big as its type makes it; it goes in the middle of `world`, clear of the cards there.
      const { w, h } = cardRect({ id: '', type: action.type, position: world, params: {} })
      const middle = clearSpot(world, { w, h }, act.allRects(store), inView())
      void place(act.createNode(store, action.type, { x: middle.x - w / 2, y: middle.y - h / 2 }), middle, { w, h })
    } else if (action.do === 'step') {
      a.openPicture({ node: action.node, tool: kindName(action.step) })
    } else if (action.do === 'command') {
      // The app's commands run as their keys do; none listed reads which key it was.
      const handler = action.app ? Object.entries(keys.handlers).find(([id]) => id === action.id)?.[1] : undefined
      if (handler) handler(new KeyboardEvent('keydown'))
      else if (!action.app) keys.runCommand(action.id)
    } else if (action.do === 'go') {
      const node = store.state.doc.nodes[action.node]
      const p = readImage(node)
      if (node && p) navigation.goTo(nodeRect(node, p), { pulse: action.node })
    } else if (action.do === 'connect') {
      if (from.from === 'input') void act.connect(store, action.node, from.node, from.role)
    } else if (action.do === 'story') goTo(store, { workspace: 'script', writeScript: true })
    else if (action.do === 'paste') pasteAt(world)
    else keys.handlers.selectAll(new KeyboardEvent('keydown'))
  }

  /** Below card `node`, where what is pasted from its menu goes. */
  const below = (node: string): Point => {
    const n = store.state.doc.nodes[node]
    const p = readImage(n)
    if (!n || !p) return n?.position ?? { x: 0, y: 0 }
    const r = nodeRect(n, p)
    return { x: r.x + r.w / 2, y: r.y + r.h + act.NODE_SIZE / 2 }
  }

  /**
   * The entries of the right-click menu of card `node`, which act on the selection it is in: the selection toolbar's
   * actions in their groups, with 粘贴 after 复制, then the plugins' `context` menu, each set apart by a line.
   */
  const cardEntries = (node: string): (MenuEntry | 'line')[] => {
    const ids = [...scene.selected]
    const entry = ({ label, hint, disabled, badge, choices, run, drag }: CardAction): MenuEntry => ({
      label,
      ...(hint ? { hint } : {}),
      ...(disabled ? { disabled } : {}),
      ...(badge ? { badge } : {}),
      ...(drag ? { drag } : {}),
      ...(choices ? { choices } : {}),
      run: () => run(null),
    })
    const actions = cardActions(store, ids, ids.length === 1 ? a.verbs(node, opened?.at) : null, keyOf, a.several, check)
    const paste: MenuEntry = {
      label: '粘贴',
      hint: `${MOD}V`,
      ...(pasteBlocked ? { disabled: pasteBlocked } : {}),
      run: () => pasteAt(below(node)),
    }
    const own = lined(actions, (x) => (x.id === 'copy' && holds(store.state, 'edit') ? [entry(x), paste] : [entry(x)]))
    return [
      ...own.flatMap((x): (MenuEntry | 'line')[] => (x === 'line' ? ['line'] : x)),
      ...(plugins.length ? ['line' as const] : []),
      ...plugins.map((c) => ({ label: c.data.title, run: () => void act.runPluginCommand(contributionId(c)) })),
    ]
  }

  /**
   * The entries of wire `edge`'s right-click menu: the roles its picture takes, or for a text's line where its words go
   * in the picture's prompt, then 断开.
   */
  const wireEntries = (edge: string): (MenuEntry | 'line')[] => {
    const e = store.state.doc.edges[edge]
    const recipe = e && readImage(store.state.doc.nodes[e.to.node])?.recipe
    if (!e || !holds(store.state, 'edit')) return []
    const cut: MenuEntry = {
      label: '断开',
      hint: keyOf('remove'),
      run: () => void act.disconnect(store, edge).then(() => a.setEdgeSelected(null)),
    }
    if (e.to.port === PROMPT) {
      const mode = storedTextMode(store.state.doc.nodes[e.to.node])
      if (templateJoin(mode, readText(store.state.doc.nodes[e.from.node])?.text)) return [cut]
      return [
        ...TEXT_MODES.map((m) => ({ label: joinName[m], picked: m === (mode ?? 'replace'), run: () => act.joinText(store, e.to.node, m) })),
        'line',
        cut,
      ]
    }
    const roles = recipe ? modelInputs(store.state.backend, recipe.model, recipe.output).images.map((input) => input.role) : []
    return [
      ...inputRoleChoices(store, edge, e.to.node, e.to.port as Role, roles).map(({ role, name, picked, taken }) => ({
        label: name,
        picked,
        ...(taken ? { disabled: taken } : {}),
        run: () => {
          if (!picked && !taken) void act.rewire(store, edge, e.to.node, role)
        },
      })),
      'line',
      cut,
    ]
  }

  return { opened, add, fromPicture, context, pick, close, cardEntries, wireEntries, pasteBlocked }
}
