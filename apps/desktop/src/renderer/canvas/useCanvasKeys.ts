import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react'
import type { ProjectDocument } from '@picreation/core'
import type { WhenContext } from '@picreation/plugin-api'
import type { KeyCommand } from '@picreation/kernel/shared/appContributions'
import { APP } from '@picreation/kernel/shared/nodeTypes'
import { savedViews } from '@picreation/kernel/shared/savedView'
import * as act from '../actions'
import { openDelivery } from '../chrome/ExportCard'
import { holdsWords, isPressable, isSlider, isTyping } from '../keys'
import { matchKey, type KeyBinding } from '../keymap'
import { covered } from '../modal'
import { goTo } from '../pages'
import { openPanel } from '../panels'
import { openPlace } from '../places/places'
import { stepFieldsOf } from '../registry'
import { holds, type Store } from '../store'
import { toast } from '../toast'
import { ASK_TO_EDIT } from '../ui/labels'
import { toWorld, zoomAt, type Point } from './camera'
import { askNeeds, choosePlace, runAll } from './CardControls'
import { openCard, paramsOpen, showParams } from './params'
import { revealRunPrice } from './prices'
import { copy, transfer } from './clipboard'
import { pickOf } from './editPage'
import type { EditPage } from './hooks/useEditPage'
import type { BringIn } from './hooks/useBringIn'
import { NOTHING, type Scene } from './hooks/useScene'
import { cancelGesture } from './gesture'
import { incoming } from './incoming'
import { openSweep } from './Inspector'
import { resizeBrush, type MaskMode } from './MaskTool'
import { mapShown } from './minimapModel'
import type { Navigation } from './navigation'
import type { ReviewCommands } from './ReviewView'
import type { View } from './view'

/** The canvas as a key finds it, and what its keys do. */
export interface CanvasKeys {
  /** The comparison over the canvas has every key. */
  comparing: boolean
  drafting: boolean
  editing: boolean
  /** The tool in hand on the picture's page works at once: Enter ends it, whichever button was pressed last. */
  instant: boolean
  /** A stack is reviewed over the canvas, which steps back: only review's keys work. */
  reviewing: boolean
  /** What a binding's `when` is tested against (registry.ts `whenContext`). */
  context: WhenContext
  /** The merged key table (keymap.ts). */
  keymap: readonly KeyBinding[]
  /** What each of the app's commands a key runs does; Escape is this hook's own. */
  handlers: Record<Exclude<KeyCommand, 'escape'>, (e: KeyboardEvent) => void>
  /** Runs a plugin's command by its global id. */
  runCommand(id: string): void
  leaveDraft(): void
  /**
   * Ends the innermost thing on the picture's page: what the tool in hand is doing, a drag or a lasso, say
   * (`cancelGesture`), a card chosen in the 3D view, or the tool; false with none of them.
   */
  dropTool(): boolean
  exitEdit(): void
  closeReview(): void
  /** Folds the agent's prompt line, the last thing opened over the canvas; false when it was not open. */
  closeLine(): boolean
  deselect(): void
  /** Copies or cuts the selection; not called while a field or the settings have the keys, or text is selected. */
  copy(e: ClipboardEvent, cut: boolean): void
  paste(e: ClipboardEvent, pointer?: Pick<PointerEvent, 'clientX' | 'clientY'>): void
}

/**
 * Gives the keys' focus to the picture being edited once its tool is put away: left on the tool's button, a ring would
 * show it as if it were still in hand.
 */
const toPicture = () => document.querySelector<HTMLElement>('.canvas.editing .node[tabindex]')?.focus({ preventScroll: true })

/**
 * The canvas's keys, from the merged key table, and its clipboard. Typing in a field keeps its keys, except Escape. Returns whether
 * Space is held, which turns a left drag into a pan; `root` shows the panning cursor meanwhile.
 */
export function useCanvasKeys(keys: CanvasKeys, root: RefObject<HTMLElement | null>): RefObject<boolean> {
  const space = useRef(false)
  // The listeners stay put and read the canvas as it last rendered.
  const latest = useRef(keys)
  useLayoutEffect(() => {
    latest.current = keys
  })
  useEffect(() => {
    /** The button last pressed with the pointer, which keeps the focus from then on. */
    let pressed: EventTarget | undefined
    const press = (e: PointerEvent) => {
      pressed = e.composedPath().find(isPressable)
    }
    // A chooser takes focus on opening and keeps keydowns from bubbling. A held run key must not press
    // the newly focused option, even if the modifier has since been released.
    let runCode: string | undefined
    const keepRun = (e: KeyboardEvent) => {
      if (!e.repeat) {
        if (e.code === runCode) runCode = undefined
        return
      }
      // The location menu can also open from a chip, without a run command.
      const picking = e.key === 'Enter' && e.target instanceof HTMLElement && e.target.matches('.place-pick')
      if (!picking && (!runCode || e.code !== runCode)) return
      e.preventDefault()
      e.stopPropagation()
    }
    const down = (e: KeyboardEvent) => {
      const k = latest.current
      // A place, a card or the comparison holds the keys while it shows.
      const binding = matchKey(e, k.context, k.keymap)
      const app = binding?.plugin === APP
      // Preferences is the desktop-wide chord, including while a field or 浏览结果 has the rest of the canvas keys.
      const settings = app && binding.command === 'settings'
      // A modal owns every key, while 浏览结果 only owns canvas keys: the normal desktop preferences chord remains there.
      if (covered() || (k.comparing && !settings)) return
      if (e.defaultPrevented) {
        // Submitting a prompt with plain Enter can move focus into the chooser just like the run shortcut.
        if (e.key === 'Enter' && !e.repeat && !e.shiftKey && !e.isComposing) {
          if (e.target instanceof HTMLElement && e.target.hasAttribute('data-submit-on-enter')) runCode = e.code
        }
        return
      }
      if (app && binding.command === 'escape') {
        // Leaves the innermost thing the canvas is in.
        if (k.reviewing) k.closeReview()
        else if (k.drafting) k.leaveDraft()
        else if (k.editing) {
          // From a field with words in it, the first only leaves the field, as in the panels of the other pages (modal.ts).
          if (holdsWords(e.target)) (e.target as HTMLElement).blur()
          else if (!k.dropTool()) k.exitEdit()
        } else if (!k.closeLine()) k.deselect()
        return
      }
      if (!settings && (e.target as HTMLElement | null)?.tagName === 'AUDIO') return
      const run = app && binding.command === 'run'
      const submit = run && k.editing && (e.metaKey || e.ctrlKey || e.altKey)
      if (isTyping(e.target) && !settings && !submit) return
      if (isSlider(e.target) && /^(Arrow|Page|Home|End)/.test(e.key)) return
      // Enter presses the button that has the focus, a chip opening its menu, say; flying into the picture selected as
      // well would do two things at once. In a tool that works at once, on the button last pressed with the pointer, that
      // would do the last thing again, as turning the picture once more: there Enter is 完成, as that button says. A button
      // the keys went to is there to be pressed.
      // Behind 浏览结果, a button of the canvas pressed before it opened still has the focus, and is not what is meant.
      const behind = () => k.reviewing && (e.target as HTMLElement).closest('.review, .canvas')?.matches('.canvas')
      const presses = isPressable(e.target) && !behind()
      const ends = app && k.instant && binding.command === 'putToolAway' && e.target === pressed
      if (e.key === 'Enter' && !(e.metaKey || e.ctrlKey || e.altKey) && presses && !ends) {
        // Enter repeats native clicks. Holding the key that uncovered a price must never accept it.
        if (!k.reviewing && (e.target as HTMLElement).matches('.card2d-run')) {
          if (e.repeat) e.preventDefault()
          else runCode = e.code
        }
        return
      }
      if (e.code === 'Space') {
        // A button reached by Tab keeps its native press, in particular a question's answer, which ignores Enter.
        if (presses) return
        space.current = true
        root.current?.classList.add('panning')
        e.preventDefault()
        return
      }
      if (!binding) return
      // ⌘/Ctrl and Alt chords have browser meanings too (select the page's text, zoom the page, go back a page), which
      // must not also happen.
      if (e.metaKey || e.ctrlKey || e.altKey) e.preventDefault()
      if (run && !e.repeat) runCode = e.code
      // The app's bindings are APP_KEYBINDINGS, each of which names a KeyCommand.
      if (app) k.handlers[binding.command as Exclude<KeyCommand, 'escape'>](e)
      else k.runCommand(binding.command)
    }
    const up = (e: KeyboardEvent) => {
      if (e.code === runCode) runCode = undefined
      if (e.code === 'Space') {
        space.current = false
        root.current?.classList.remove('panning')
      }
    }
    const ours = (e: ClipboardEvent) => !covered() && !isTyping(e.target)
    // Text selected on the page, such as a line of the log, is what a copy takes, as on any page, even while pictures
    // are selected too.
    const textSelected = () => getSelection()?.isCollapsed === false
    const copying = (e: ClipboardEvent) => ours(e) && !textSelected()
    const onCopy = (e: ClipboardEvent) => {
      if (copying(e)) latest.current.copy(e, false)
    }
    const onCut = (e: ClipboardEvent) => {
      if (copying(e)) latest.current.copy(e, true)
    }
    // The floating project bar is outside the canvas in the DOM. Crossing it must not send a paste to the centre.
    let pointer: Pick<PointerEvent, 'clientX' | 'clientY'> | undefined
    const move = ({ clientX, clientY }: PointerEvent) => {
      pointer = { clientX, clientY }
    }
    const leave = (e: PointerEvent) => {
      if (e.relatedTarget === null) pointer = undefined
    }
    const onPaste = (e: ClipboardEvent) => {
      if (ours(e)) latest.current.paste(e, pointer)
    }
    window.addEventListener('pointerdown', press, true)
    window.addEventListener('pointermove', move, true)
    window.addEventListener('pointerout', leave, true)
    window.addEventListener('keydown', keepRun, true)
    window.addEventListener('keydown', down)
    window.addEventListener('keyup', up)
    window.addEventListener('paste', onPaste)
    window.addEventListener('copy', onCopy)
    window.addEventListener('cut', onCut)
    return () => {
      window.removeEventListener('pointerdown', press, true)
      window.removeEventListener('pointermove', move, true)
      window.removeEventListener('pointerout', leave, true)
      window.removeEventListener('keydown', keepRun, true)
      window.removeEventListener('keydown', down)
      window.removeEventListener('keyup', up)
      window.removeEventListener('paste', onPaste)
      window.removeEventListener('copy', onCopy)
      window.removeEventListener('cut', onCut)
    }
  }, [root])
  return space
}

/** What the canvas's keys and clipboard act on. */
interface KeyTargets {
  store: Store
  view: View
  doc: ProjectDocument
  scene: Scene
  edgeSelected: string | null
  setEdgeSelected(id: string | null): void
  setSelection(ids: ReadonlySet<string>): void
  /** What the keys do in the 3D view, while one is open (`focusKeysOf`). */
  focus: { pick(i: number): void; use(): void; putDown(): boolean } | null
  runPicture(id: string): void
  /** What runs the new picture being written, as its 生成 button does; null without one. */
  draftRun: RefObject<(() => void) | null>
  /** Asks for the words picture `id`, which has none, is made from (`CardActions.askPrompt`). */
  askPrompt(id: string): void
  openDepth(id: string): void
  /** Opens picture `id` to edit; false when no step can edit it. */
  edit(id: string): boolean
  variant(id: string): void
  /** Looks at the state before (-1) or after (1) the one looked at on the picture's page. */
  chooseStepBy(by: -1 | 1): void
  /** Moves the edited picture's chosen step one place earlier (-1) or later (1). */
  moveStep(by: -1 | 1): void
  page: EditPage | null
  fitEdit(): void
  /** The picture panel's bright button, if the page offers an action. */
  editButton(): HTMLButtonElement | null | undefined
  compare(): void
  /** Reviews the results of the pictures `ids`, in that order, and drives the review once open. */
  review: ReviewCommands & { open(ids: string[]): void }
  group(): void
  tidy(): void
  navigation: Navigation
  center(): Point
  local(e: Pick<PointerEvent, 'clientX' | 'clientY'>): Point
  /** Where the paste the shell makes for a menu's 粘贴 lands, on the canvas; the next paste event takes it. */
  menuPaste: RefObject<Point | null>
  bring: Pick<BringIn, 'bringIn' | 'busyElsewhere'>
}

type KeyHandler = 'instant' | 'handlers' | 'runCommand' | 'dropTool' | 'closeLine' | 'deselect' | 'copy' | 'paste'

/** What each key command does on the canvas, and what copy, cut and paste do there. */
export function keyHandlers(t: KeyTargets): Pick<CanvasKeys, KeyHandler> {
  const { store, view, doc, scene, edgeSelected, setEdgeSelected, setSelection, focus, navigation, center } = t
  const { selected, solo, byId, frameById, membersOfFrame, items, cards } = scene
  /** Shows the selected card's result `by` places on from the one it shows, stopping at either end. */
  const stepResult = (by: number) => {
    const p = solo ? byId.get(solo)?.p : undefined
    if (!solo || !p || store.state.focus.edit) return
    const next = p.current + by
    if (next >= 0 && next < p.results.length) void act.setCurrent(store, solo, next)
  }
  /** Kept from the words of the tool it takes in hand, which take the keys and would otherwise get the letter. */
  const mark = (e: KeyboardEvent, mode: MaskMode) => {
    e.preventDefault()
    t.page?.do.markWith(mode)
  }
  const instant = !!t.page && (t.page.instant || t.page.once) && t.page.hand !== null
  return {
    instant,
    handlers: {
      undo: () => void act.undo(store),
      redo: () => void act.redo(store),
      // The digit's place on the keyboard: that is what the binding matched.
      focusCard: (e) => focus?.pick(Number(e.code.at(-1)) - 1),
      focusUse: () => focus?.use(),
      previousStep: () => t.chooseStepBy(-1),
      nextStep: () => t.chooseStepBy(1),
      // Enter only ends what costs nothing: a run is asked for by ⌘/Ctrl+Enter or its button.
      putToolAway: (e) => {
        if (!instant || !t.page?.do.putAway()) return
        // Kept from the button that has the focus, which would be pressed as well.
        e.preventDefault()
        toPicture()
      },
      stepEarlier: () => t.moveStep(-1),
      stepLater: () => t.moveStep(1),
      compareStep: (e) => {
        // Held keys repeat; the press began with the first and ends when the key comes up, or the window loses the keys
        // and with them the release.
        if (e.repeat || !t.page?.comparable) return
        const release = t.page.do.compare(e.timeStamp)
        const end = (u: Event) => {
          if ('code' in u && u.code !== e.code) return
          window.removeEventListener('keyup', end)
          window.removeEventListener('blur', end)
          release(u.type === 'keyup' ? u.timeStamp : undefined)
        }
        window.addEventListener('keyup', end)
        window.addEventListener('blur', end)
      },
      maskBrush: (e) => mark(e, 'brush'),
      maskLasso: (e) => mark(e, 'lasso'),
      maskObject: (e) => mark(e, 'object'),
      brushSmaller: () => resizeBrush(-1),
      brushLarger: () => resizeBrush(1),
      remove: () => {
        if (edgeSelected) void act.disconnect(store, edgeSelected).then(() => setEdgeSelected(null))
        else if (selected.size) void act.removeCards(store, [...selected])
      },
      run: (e) => {
        if (e.repeat) return
        if (t.page) {
          const button = t.editButton()
          if (!button || button.disabled) return
          // A generic shortcut is not consent to the one location the button names.
          if (button.closest('[data-choose-place]')) choosePlace(store, t.page.node)
          else button.click()
          return
        }
        // Check the price of the same button the key presses: a draft takes precedence over any selection.
        const draft = t.draftRun.current
        if (revealRunPrice(store, draft ? 'draft' : solo ? 'picture' : 'set')) return
        if (draft) draft()
        else if (solo) t.runPicture(solo)
        // As a click on 全部生成 does: what the first lacks opens in its menu, and its words are asked for. A frame runs
        // the pictures it holds, as its own 生成 button does.
        else
          runAll(store, [...new Set([...selected].flatMap((id) => (frameById.has(id) ? membersOfFrame(id) : [id])))], {
            select: (id) => setSelection(new Set([id])),
            lacking: (id) => askNeeds(store, id),
            prompt: (id) => t.askPrompt(id),
          })
      },
      // Kept from the prompt it opens, which would otherwise get the letter.
      prompt: (e) => {
        if (!solo) return
        e.preventDefault()
        openCard(store, solo, view.tiers.of(solo) === 'full')
      },
      openDepth: () => solo && t.openDepth(solo),
      compare: () => t.compare(),
      review: () => t.review.open(scene.comparable),
      reviewNext: () => t.review.next(),
      reviewPrevious: () => t.review.previous(),
      reviewGrid: () => t.review.grid(),
      reviewLike: () => t.review.like(),
      reviewLikedOnly: () => t.review.likedOnly(),
      reviewPick: (e) => {
        // Kept from a button behind the review that still has the focus, which would be pressed as well.
        e.preventDefault()
        t.review.pick()
      },
      reviewRemove: () => t.review.remove(),
      reviewExport: () => t.review.export(),
      onlyLiked: () => store.set({ onlyLiked: !store.state.onlyLiked }),
      like: () => {
        // Liked if any was not: one key both marks a selection and, pressed again, clears it.
        const ids = [...selected].filter((i) => byId.has(i))
        const all = ids.every((i) => {
          const p = byId.get(i)?.p
          return p?.results[p.current]?.liked
        })
        void act.like(store, ids, !all)
      },
      previousResult: () => stepResult(-1),
      nextResult: () => stepResult(1),
      // On a picture's page, the state it looks at, as its button does.
      export: () => openDelivery(store, 'export', t.page ? { picks: pickOf(t.page.node, t.page.doc, t.page.at.card) } : [...selected]),
      variant: (e) => solo && !e.repeat && t.variant(solo),
      sweep: () => solo && byId.get(solo)?.p.recipe && openSweep(store, solo),
      group: () => t.group(),
      ungroup: () => {
        const ungroup = [...selected].filter((i) => frameById.has(i))
        if (ungroup.length) void act.remove(store, ungroup)
      },
      toFront: () => selected.size && void act.reorder(store, [...selected], 'front'),
      toBack: () => selected.size && void act.reorder(store, [...selected], 'back'),
      selectAll: () => setSelection(new Set([...items, ...cards].map((i) => i.node.id))),
      fitAll: () => (t.page ? t.fitEdit() : navigation.fitAll()),
      fitSelection: () => navigation.fitSelection(),
      nextGroup: () => navigation.group(1),
      previousGroup: () => navigation.group(-1),
      back: () => navigation.back(),
      savedView: (e) => {
        const saved = savedViews(doc)[Number(e.code.at(-1)) - 1]
        if (saved) navigation.show(saved.rect)
      },
      tidy: () => t.tidy(),
      minimap: () => {
        const shown = mapShown(store.state.preferences.minimap, scene.map, view.viewport)
        act.savePreferences(store, { minimap: shown ? 'hidden' : 'shown' })
      },
      forward: () => navigation.forward(),
      search: () => store.set({ openSearch: true }),
      // Kept from the field it opens, which would otherwise get the slash.
      agent: (e) => {
        e.preventDefault()
        store.set({ openAgent: true })
      },
      // Kept from the new picture's description, which takes the keys as it opens and would otherwise get the letter.
      add: (e) => {
        e.preventDefault()
        store.set({ openAdd: true })
      },
      selectTool: () => {
        if (t.page?.do.putAway()) toPicture()
        store.set({ tool: 'select' })
      },
      panTool: () => store.set({ tool: 'pan' }),
      inspector: () => {
        const { edited, pageFolded } = store.state
        if (edited) openPanel(store, 'right', pageFolded)
        else showParams(store, !paramsOpen(store.state))
      },
      // Kept from the editor, which would otherwise get the letter; not again while editing, which would lose the step.
      editPicture: (e) => {
        if (!solo || (store.state.focus.edit && !store.state.focus.depth)) return
        if (t.edit(solo)) e.preventDefault()
      },
      zoomReset: () => view.glide(zoomAt(view.heading, { x: view.viewport.w / 2, y: view.viewport.h / 2 }, 1 / view.heading.z)),
      zoomIn: () => view.glide(zoomAt(view.heading, { x: view.viewport.w / 2, y: view.viewport.h / 2 }, 1.5), 200),
      zoomOut: () => view.glide(zoomAt(view.heading, { x: view.viewport.w / 2, y: view.viewport.h / 2 }, 1 / 1.5), 200),
      library: () => goTo(store, { home: true }),
      settings: () => openPlace(store, 'settings'),
    },
    runCommand: (id) => void act.runPluginCommand(id),
    dropTool: () => {
      if (cancelGesture() || focus?.putDown()) return true
      if (!t.page?.do.putAway()) return false
      toPicture()
      return true
    },
    closeLine: () => {
      if (!store.state.agentLine) return false
      store.set({ agentLine: false })
      return true
    },
    deselect: () => {
      if (store.state.openCard !== null) return store.set({ openCard: null })
      setSelection(NOTHING)
      setEdgeSelected(null)
    },
    // The cards go to the system clipboard (`transfer`), so a copy can be pasted into another project.
    copy: (e, cut) => {
      if (view.open) return
      const copied = copy(doc, selected, stepFieldsOf(store.state.contributions.entries))
      if (!copied || !e.clipboardData) return
      e.preventDefault()
      const words = transfer(copied)
      e.clipboardData.setData('text/plain', words.text)
      e.clipboardData.setData('text/html', words.html)
      // One picture also goes as an image, for chat apps and image editors; pasting here still takes the pictures.
      const [only] = copied.nodes
      if (only && copied.nodes.length === 1) void act.copyImage(store, only.key, words).catch(act.failed)
      if (cut)
        void act.remove(
          store,
          copied.nodes.map((n) => n.key),
        )
    },
    paste: (e, pointer) => {
      const menu = t.menuPaste.current
      t.menuPaste.current = null
      const data = e.clipboardData
      if (t.bring.busyElsewhere() || !data) return
      const what = incoming([...data.files], (type) => data.getData(type))
      if (!what) return
      e.preventDefault()
      // A project file comes in as a project of its own and leaves this one as it is, so a page that may open projects
      // (`own`) brings it in where it only looks. One that may edit but not open projects is refused by the kernel in its
      // words; one that may do neither is told it only looks, as for anything else.
      if (holds(store.state, 'edit') || (what.kind === 'project' && holds(store.state, 'own')))
        t.bring.bringIn(what, menu ?? (pointer ? toWorld(view.camera, t.local(pointer)) : center()))
      else toast(ASK_TO_EDIT)
    },
  }
}
