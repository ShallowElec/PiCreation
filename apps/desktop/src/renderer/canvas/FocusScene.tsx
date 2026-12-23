/**
 * The focus view, drawn: the picture looked into and the cards of its groups (focus.ts) in the world, where
 * the camera's one transform moves them with it, and the bar along the bottom that says which group is chosen. The
 * scene is built, laid out and decoded while its picture is selected on its own and only shown once it opens, so opening
 * it renders nothing new and the camera starts to fly in the next frame.
 */
import { memo, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import type { ProjectDocument } from '@picreation/core'
import { assetUrl, thumbUrl, type Contribution, type RunState } from '@picreation/kernel/shared/api'
import {
  currentResult,
  freshness,
  inputEdges,
  inputSlot,
  isStale,
  modelInputs,
  readImage,
  remakesSame,
  roleName,
  shownResult,
  stepChain,
  stillOf,
} from '@picreation/kernel/shared/image'
import { roleHue } from '@picreation/kernel/shared/roles'
import { failedStep, stepsOf } from '@picreation/kernel/shared/steps'
import { readText } from '@picreation/kernel/shared/text'
import { steppedWidth } from '@picreation/kernel/shared/thumbs'
import * as act from '../actions'
import type { ModelPick } from '../actions'
import { motionOff } from '../motion'
import { PluginMount } from '../plugins/PluginMount'
import { useWhenContext, visible } from '../registry'
import { holds, useStore, type Store } from '../store'
import * as icon from '../icons'
import { toast } from '../toast'
import { ASK_TO_EDIT, BLOCKED, CountBadge } from '../ui/labels'
import { PERSPECTIVE, type Rect } from './camera'
import { BusyRun, choosePlace, RunGo, runOrFix, useNeeding, type CardActions } from './CardControls'
import { DiffChips } from './DiffChips'
import { editFrame, useStepChecks, type StepKinds } from './EditLayer'
import type { EditPage } from './hooks/useEditPage'
import { Clip, useDecodedSrc } from './ImageNode'
import { RunOverlay } from './NodeCard'
import { othersOf } from './RecipeBar'
import {
  cardKey,
  chooseGroup,
  findCard,
  focusCamera,
  focusFit,
  focusGroups,
  HISTORY,
  LIFT,
  stateBox,
  type FocusCard,
  type FocusChoice,
  type FocusGroup,
  type FocusLayout,
  type Placed,
  stepChoice,
} from './focus'
import type { FocusFrame } from './hooks/useCameraBinding'
import { useFailure } from './hooks/useCheck'
import { queuedSteps, runningStep, stepBadge } from './stepState'
import { useView, type View } from './view'

/** A picture's focus view as the canvas holds it: its groups, where their cards sit, the camera's way in, and the card chosen. */
export interface FocusView {
  id: string
  rect: Rect
  /** All focus groups, retained for the existing focus keys and legacy view. */
  groups: FocusGroup[]
  /** The cards the scene itself draws. The edit page owns its state row. */
  sceneGroups: FocusGroup[]
  layout: FocusLayout
  frame: FocusFrame
  choice: FocusChoice | null
  choose(choice: FocusChoice | null): void
  /** The camera's zoom once the view is open, which the cards' thumbnails are loaded for. */
  zoom: number
  /** Whether it is laid out in 3D, the older results fanned back behind the picture, or flat, in rows. */
  deep: boolean
}

/**
 * The focus view of picture `id` at `rect`, or null without one. `inspector` says whether the inspector shows, whose
 * part of the window the camera keeps the view out of. `open` says whether the view shows, and `editing` the step of the
 * editor it has flattened into and comes back from, if it has. The card chosen goes back to none for another picture, and
 * once the view is left, so it opens again on the picture itself.
 */
export function useFocusView({
  store,
  view,
  doc,
  id,
  rect,
  inspector,
  open,
  editing,
  page,
}: {
  store: Store
  view: View
  doc: ProjectDocument
  id: string | null
  rect: Rect | null
  inspector: boolean
  open: boolean
  editing: { step: string | null } | null
  /** The single-picture page, when its flat or depth scene is being drawn. */
  page?: EditPage | null
}): FocusView | null {
  const { entries } = useStore(store, (s) => s.contributions)
  const context = useWhenContext(store)
  const cards = useMemo(
    () =>
      visible(
        entries.filter((e): e is Contribution<'depthCards'> => e.kind === 'depthCards'),
        context,
      ),
    [entries, context],
  )
  // Reduced motion keeps the view flat, as the 3D view turned off does: a cut into a scene in depth is the harder to follow.
  const deep = useStore(store, (s) => s.preferences.depthView) && !motionOff()
  const viewport = useView(view, (v) => v.viewport)
  // The card chosen is kept as what it stands for, so a result made current or a step added moves no choice onto
  // another card; one no longer in the view is no choice.
  const [chosen, setChosen] = useState<{ id: string; key: string | null }>({ id: '', key: null })
  const shown = open || editing !== null
  useEffect(() => {
    if (!shown) setChosen({ id: '', key: null })
  }, [shown])
  // A run with no prompt asks for it in the picture's own inspector (`writePrompt`), which a card chosen stands in for.
  const asking = useStore(store, (s) => id !== null && s.writePrompt === id)
  useEffect(() => {
    if (asking) setChosen({ id: '', key: null })
  }, [asking])
  // Back from the editor, the view opens on what that showed: the step it was on, or with none the picture as it is now,
  // never 原图. On the way in it keeps what it shows.
  const [edited, setEdited] = useState(editing)
  if (editing !== edited) setEdited(editing)
  const last = editing ?? edited
  if (id && last && !(editing && open)) {
    const key = last.step && cardKey({ kind: 'step', step: last.step })
    if (chosen.id !== id || chosen.key !== key) setChosen({ id, key })
  }
  const groups = useMemo(() => (id ? focusGroups(doc, id, cards) : []), [doc, id, cards])
  // The editor's bottom row already names every state. Keep its spatial scene to the relationships a depth view adds:
  // inputs at the left and older results behind the picture.
  const sceneGroups = useMemo(() => (page ? groups.slice(0, HISTORY + 1) : groups), [groups, page])
  // `rect` is a new object on every render of the canvas; its values are what count.
  const placed = rect !== null
  const [x, y, w, h] = rect ? [rect.x, rect.y, rect.w, rect.h] : [0, 0, 0, 0]
  const choice = useMemo(() => (chosen.id === id ? findCard(sceneGroups, chosen.key) : null), [chosen, id, sceneGroups])
  // 原图 or a step shows in the picture's place, so it is let go of as soon as the view starts to close: the picture that
  // flies home is then the one the canvas shows there.
  const closing = useView(view, (v) => choice?.group === STEPS_GROUP && !!v.open?.closing)
  if (closing) setChosen({ id: '', key: null })
  // Only an older result chosen takes room beside the picture, so the camera makes way for it as it is picked and goes
  // back once it is put down.
  const olderChosen = choice?.group === HISTORY
  // Laid out for the window, as the run row under the picture keeps its size on screen whatever the view's zoom.
  const layout = useMemo(
    () => focusFit({ x, y, w, h }, sceneGroups, deep, olderChosen, viewport, inspector, page),
    [x, y, w, h, sceneGroups, deep, olderChosen, viewport, inspector, page],
  )
  const frame = useMemo<FocusFrame | null>(
    () => (id ? { node: id, to: (vp) => focusCamera(layout, { x: x + w / 2, y: y + h / 2 }, vp, inspector, page) } : null),
    [id, x, y, w, h, layout, inspector, page],
  )
  // One object while nothing it holds changes, so the scene, which is memoised, draws again only then.
  return useMemo(
    () =>
      id && placed && frame && groups.length
        ? {
            id,
            rect: { x, y, w, h },
            groups,
            sceneGroups,
            layout,
            frame,
            choice,
            choose: (next: FocusChoice | null) => {
              const card = next && sceneGroups[next.group]?.cards[next.card]
              setChosen({ id, key: card ? cardKey(card) : null })
            },
            zoom: frame.to(viewport).z,
            deep,
          }
        : null,
    [id, placed, x, y, w, h, groups, sceneGroups, layout, frame, choice, viewport, deep],
  )
}

/**
 * What the keys do in focus view `focus`: choose group `i`, step `by` through the chosen group's cards (from group
 * `start` with none chosen), and take the card chosen: an older result becomes the current one where the page may
 * edit, and a step opens in the editor (`edit`) where the page may edit, or else says to ask the owner.
 */
export function focusKeysOf(
  focus: FocusView,
  { mayEdit, edit, open }: { mayEdit: boolean; edit(id: string, step: string): void; open: (() => void) | undefined },
) {
  return {
    // The key of a group does what its button on the bar does; an empty group's button says why under the pointer, and
    // its key, which has no pointer to show that by, says it as a notice.
    group: (i: number) => {
      const why = pressGroup(focus, i, open, mayEdit)
      if (why) toast(why)
    },
    step: (by: -1 | 1, start: number) => focus.choose(stepChoice(focus.groups, focus.choice, by, start)),
    use: () => {
      const card = focus.choice && focus.groups[focus.choice.group]?.cards[focus.choice.card]
      if (card?.kind === 'result' && mayEdit) void act.setCurrent(focus.id, card.index)
      else if (card?.kind === 'step') {
        if (mayEdit) edit(focus.id, card.step)
        else toast(ASK_TO_EDIT)
      }
    },
  }
}

/**
 * The run button of picture `id` in its focus view, under the picture as on its card, and the only one of the view: the
 * inspector's foot says only what a run takes. In its place, a run that waits or is under way is cancelled by a button
 * that says so, as the view has the room. A run that waits on where it runs opens the inspector's 运行于 chooser, as the
 * inspector's own button did; one that lacks a file or plugin opens its 缺 N 项 menu, as the run key does while the view
 * is `open`. A failed run says why over the picture's foot (FocusFailed).
 */
function FocusRun({
  store,
  doc,
  id,
  open,
  actions,
  also,
}: {
  store: Store
  doc: ProjectDocument
  id: string
  open: boolean
  actions: CardActions
  also: ModelPick[] | undefined
}) {
  const run = useStore(store, (s) => s.runs.get(id))
  const mayRun = useStore(store, (s) => holds(s, 'run'))
  const backend = useStore(store, (s) => s.backend)
  const needing = useNeeding(store, [id], open)
  const p = readImage(doc.nodes[id])
  if (!p?.recipe || !mayRun) return null
  if (run?.state === 'running' || run?.state === 'queued') return <BusyRun store={store} id={id} run={run} actions={actions} />
  const roles = inputEdges(doc, id).map((e) => e.role)
  return (
    <>
      <RunGo
        store={store}
        id={id}
        recipe={p.recipe}
        made={p.results[p.current]?.made?.provenance}
        run={run}
        freshness={freshness(doc, id)}
        others={othersOf(also, p.recipe, backend, roles)}
        go={() => runOrFix(store, id, actions, { choose: () => choosePlace(store, id), lacking: () => needing[1](true) })}
        needing={needing}
      />
    </>
  )
}

/**
 * Why picture `id`'s run failed, over the foot of its picture in the focus view as on its card, as wide as the picture
 * and on two lines at most, the whole of it in the tip; the inspector's 状态 says it at length. Beside the run button it
 * had a third of the picture's width, which cut a step's reason to its name. A failed generation's 重试 is the run
 * button under the picture (runLabel); a failure of the edit steps is retried here, by running the steps alone, on a page
 * that may run. The why names the step it stopped on, as the card does (`useFailure`), and a step that still cannot run
 * as it is gets 编辑 in place of 重试, opening the editor on that step, on a page that may edit. Over a clip it stands
 * above the clip's play button, length and scrubber (canvas2d.css), as a card's band does.
 */
function FocusFailed({
  store,
  id,
  run,
  actions,
}: {
  store: Store
  id: string
  run: Extract<RunState, { state: 'failed' }>
  actions: CardActions
}) {
  const failure = useFailure(store, id, run)
  const mayRun = useStore(store, (s) => holds(s, 'run'))
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const why = failure?.line ?? run.message
  return (
    // On the picture's card, whose click chooses the picture: a click on its words or buttons keeps a step chosen.
    <span className={run.interrupted ? 'focus-reason interrupted' : 'focus-reason'} onClick={(e) => e.stopPropagation()}>
      {/* The picture's badge above says 失败, or 已中断 for a run the app was closed on. */}
      <span className="focus-reason-why" data-tip={why} aria-description={why}>
        <span className="focus-reason-text">{why}</span>
      </span>
      {run.kind === 'steps' && mayRun && !failure?.stuck && !failure?.checking && (
        <button className="chip" onClick={() => void act.runSteps(id)}>
          重试
        </button>
      )}
      {failure?.stuck && mayEdit && (
        <button className="chip" onClick={() => actions.edit(id, failure.step)}>
          编辑
        </button>
      )}
    </span>
  )
}

const placeStyle = (at: Placed, lift: number, extra?: CSSProperties): CSSProperties => ({
  transform: `translate3d(${at.x}px, ${at.y}px, ${at.z + lift}px)`,
  width: at.w,
  height: at.h,
  ...extra,
})

/**
 * Picture `focus.id`'s focus view, in the world. Hidden until `open`, so it is ready when the focus view opens; with
 * motion reduced, the card that arrives on screen is marked by a ring that closes in on it instead of a flight.
 */
export const FocusScene = memo(function FocusScene({
  store,
  doc,
  focus,
  open,
  leaving,
  kinds,
  more,
  actions,
  also,
  page,
}: {
  store: Store
  doc: ProjectDocument
  focus: FocusView
  open: boolean
  /**
   * Its picture is in the editor: the groups around the picture slide out of the window as the camera goes there, and
   * stay out, hidden, until Esc opens the view again and they slide back.
   */
  leaving: boolean
  kinds: StepKinds
  /** Reviews every result of the picture, the ones not drawn behind it too. */
  more(): void
  actions: CardActions
  /** The other models the picture's 对比 picked, which its run makes it with too. */
  also: ModelPick[] | undefined
  /** When present, the page owns its panel, run controls and state row. */
  page?: EditPage | null
}) {
  const { id, rect, sceneGroups, layout, choice, choose, zoom, deep } = focus
  const chrome = page === undefined || page === null
  const scene = useRef<HTMLDivElement>(null)
  const run = useStore(store, (s) => s.runs.get(id))
  const backend = useStore(store, (s) => s.backend)
  // The clip the person paused, by its file: it plays in the view until paused, and another clip shown plays again.
  const [paused, setPaused] = useState<string | null>(null)
  // Hidden, the scene's pictures are fetched but decoded only as they first show, in the opening frames; decoding them
  // now keeps that out. Only a head start: a picture that cannot be decoded shows, once open, as it would anyway.
  useEffect(() => {
    if (open) return
    for (const image of scene.current?.querySelectorAll('img') ?? []) image.decode().catch(() => undefined)
  }, [open, focus])
  const p = readImage(doc.nodes[id])
  // The step cards' dots say why a step cannot run, so the steps are checked while the view is built.
  const { checks } = useStepChecks(store, id, p && stepsOf(p).length ? p : null, kinds)
  // 原图 or a step chosen in the row shows large in the picture's place, in its own shape; a step with nothing made yet
  // leaves the picture there.
  const chosen = choice && sceneGroups[choice.group]?.cards[choice.card]
  const asked = chosen?.kind === 'base' || chosen?.kind === 'step' ? chosen : null
  const stepShown = p && asked?.kind === 'step' ? stepChain(p).find((l) => l.step.id === asked.step) : undefined
  const focused = page ? editFrame(page.p, page.look, kinds, page.checks.checks) : undefined
  const next = page
    ? focused
    : p
      ? ((asked?.kind === 'step' ? (stepShown?.used ?? stepShown?.output) : asked && currentResult(p)) ?? shownResult(p))
      : undefined
  // It takes the place of what is `drawn` once its file is decoded, with its shape and its tab: before that, the file
  // drawn would be cropped to the new shape. To `useDecodedSrc` they are all one picture, `id`.
  const [drawn, setDrawn] = useState({ state: asked, shown: next })
  const addressOf = (made: typeof next) => {
    const file = made && stillOf(made)
    return file && assetUrl(file)
  }
  const url = addressOf(next)
  const decoded = useDecodedSrc(id, url) === url || !url
  // The picture as it is now is kept decoded `under` a state chosen, so that letting go of the state, as closing does,
  // shows it at once. Only a head start: a file that does not decode shows as it would anyway.
  const under = !page && asked && p ? addressOf(shownResult(p)) : undefined
  const [kept, setKept] = useState<{ url: string; image: HTMLImageElement } | null>(null)
  useEffect(() => {
    if (!under) return
    let wanted = true
    const image = new Image()
    image.src = under
    const keep = () => {
      if (wanted) setKept({ url: under, image })
    }
    image.decode().then(keep, () => undefined)
    return () => {
      wanted = false
      setKept(null)
    }
  }, [under])
  const ready = decoded || url === kept?.url
  if (ready && (drawn.state !== asked || drawn.shown?.asset !== next?.asset)) setDrawn({ state: asked, shown: next })
  if (!p) return null
  const u = rect.w / 420
  const still = motionOff()
  // The current result before its edit steps: 原图, and what the seed on the picture's tab made.
  const result = currentResult(p)
  const { state, shown } = ready ? { state: asked, shown: next } : drawn
  const box = page ? stateBox(rect, next ? next.height / next.width : rect.h / rect.w) : state ? stateBox(rect, state.aspect) : rect
  const stopped = shown !== undefined && paused === shown.asset
  // A clip plays in the view, as on its card, with its scrubber; a picture shows its full file.
  const main =
    shown?.kind === 'video' ? (
      <Clip
        key={shown.asset}
        result={shown}
        name={p.name}
        small={false}
        playing={open && (!choice || asked !== null) && !stopped}
        hidden={false}
        src={assetUrl}
      />
    ) : (
      shown && <img src={assetUrl(shown.asset)} alt="" draggable={false} />
    )
  const thumb = (asset: string, w: number) => thumbUrl(asset, steppedWidth(w * zoom, window.devicePixelRatio) ?? 1024)
  const links = stepChain(p)
  const running = runningStep(run)
  const queued = queuedSteps(links, run, remakesSame(doc, id))
  const behind = isStale(freshness(doc, id))
  const failed = failedStep(links, run)
  const ring = (key: string) => still && <span key={key} className="focus-ring" aria-hidden="true" />
  /** How much of the card `i` places back in the fan, from 0, the page's background covers: more the further back. */
  const faded = (i: number) => (deep ? ({ '--faded': 0.35 * (1 - 0.8 ** (i + 1)) } as CSSProperties) : undefined)
  /** Edit step `id`: its link, its name, and what its badge in the editor says, null for a current one. */
  const stepOf = (id: string) => {
    const link = links.find((l) => l.step.id === id)
    const name = link ? (kinds.get(link.step.kind)?.data.name ?? link.step.kind) : ''
    const badge =
      link &&
      stepBadge(
        link,
        checks.get(id),
        running === id ? run : undefined,
        failed?.step === id ? failed.message : undefined,
        queued.has(id),
        behind,
      )
    return { link, name, badge }
  }

  const face = (
    card: FocusCard,
    at: Placed,
  ): { label: string; body: ReactNode; tab?: ReactNode; hue?: number; name?: ReactNode; tip?: string } => {
    switch (card.kind) {
      case 'input': {
        const source = readImage(doc.nodes[card.from])
        const r = source && shownResult(source)
        const s = r && stillOf(r)
        const inputSpec = p.recipe ? modelInputs(backend, p.recipe.model, p.recipe.output) : undefined
        const input = inputSpec && p.recipe ? inputSlot(backend, p.recipe.model, inputSpec, card.role) : undefined
        const name = input?.name ?? roleName[card.role]
        const strength =
          card.role === 'init' && inputSpec?.strength
            ? p.recipe?.strength
            : card.role === 'control'
              ? p.recipe?.control.strength
              : undefined
        return {
          label: `${name}：${source?.name ?? '未命名'}`,
          body: s && <img src={thumb(s, at.w)} alt="" draggable={false} />,
          tab: (
            <>
              {name}
              {strength !== undefined && <span className="focus-value">{strength.toFixed(2)}</span>}
            </>
          ),
          hue: roleHue[card.role],
        }
      }
      case 'text': {
        const text = readText(doc.nodes[card.from])
        return {
          label: `提示词片段：${text?.name ?? '未命名'}`,
          body: <p className="focus-words">{text?.text}</p>,
          tab: '提示词片段',
          hue: roleHue.prompt,
        }
      }
      case 'result': {
        const r = p.results[card.index]
        const s = r && stillOf(r)
        return { label: `第 ${card.index + 1} 张`, body: s && <img src={thumb(s, at.w)} alt="" draggable={false} /> }
      }
      case 'base': {
        const s = result && stillOf(result)
        return { label: '原图', body: s && <img src={thumb(s, at.w)} alt="" draggable={false} />, name: '原图' }
      }
      case 'step': {
        const { link, name, badge } = stepOf(card.step)
        const made = link?.used ?? link?.output
        const s = made && stillOf(made)
        // The dot says what the badge says, the words in its tip.
        const dot = badge === null ? 'ok' : (badge?.busy ?? badge?.tone ?? 'neutral')
        return {
          label: name,
          // A step with nothing made yet says where it stands in the card it would show its result in, 待设置 or 未运行:
          // an empty card read as one still loading.
          body: s ? (
            <img src={thumb(s, at.w)} alt="" draggable={false} />
          ) : (
            <span className="focus-empty">{badge && <span className="focus-empty-word">{badge.text}</span>}</span>
          ),
          name: (
            <>
              <span className={`focus-state ${dot}`} aria-hidden="true" />
              {name}
            </>
          ),
          tip: badge === null ? '已是最新' : (badge?.tip ?? badge?.text),
        }
      }
      case 'plugin':
        return {
          label: card.entry.data.title,
          body: (
            <PluginMount
              store={store}
              plugin={card.entry.plugin}
              component={card.entry.id}
              props={{ id }}
              fallback={<span className="focus-plugin">{card.entry.data.title}</span>}
            />
          ),
          tab: card.entry.data.title,
        }
    }
  }

  // While a run's preview stands over the picture, the tab is that run's: its seed is the recipe's, or drawn as it ends.
  const previewing = run?.state === 'running' && run.preview !== undefined
  const named = previewing ? null : state
  const step = named?.kind === 'step' ? stepOf(named.step) : null
  const seed = previewing ? (p.recipe?.seed ?? '随机') : result?.made?.seed
  const value = step ? step.badge?.text : seed !== undefined && `种子 ${seed}`
  const rest = (sceneGroups[HISTORY]?.count ?? 0) - (sceneGroups[HISTORY]?.cards.length ?? 0)
  const restWords = `还有 ${rest} 张`
  return (
    <div
      ref={scene}
      className={`focus-scene${open ? ' open' : ''}${leaving ? ' leaving' : ''}${chrome ? '' : ' page-scene'}`}
      // Its tabs and names keep at least the size they have at 100 %: at the view's own zoom, a small window shrank their
      // 12 px text to 6. The run button, a control, keeps the size it has on a card at 100 % (--control), in a row no
      // wider than the room under the picture shows (--run-room).
      style={
        {
          '--away': `${3 * rect.w}px`,
          '--ui': Math.max(1, 1 / zoom),
          '--control': 1 / zoom,
          '--run-room': `${layout.under.room * zoom}px`,
        } as CSSProperties
      }
      aria-hidden={!open}
    >
      <svg className="focus-wires" width="1" height="1" aria-hidden="true">
        {layout.cards[0]?.map((at, i) => {
          const card = sceneGroups[0]?.cards[i]
          const to = { x: box.x, y: box.y + (box.h * (i + 1)) / ((layout.cards[0]?.length ?? 0) + 1) }
          const from = { x: at.x + at.w, y: at.y + at.h / 2 }
          const dx = (to.x - from.x) / 2
          return (
            (card?.kind === 'input' || card?.kind === 'text') && (
              <path
                key={card.edge}
                d={`M${from.x} ${from.y}C${from.x + dx} ${from.y} ${to.x - dx} ${to.y} ${to.x} ${to.y}`}
                style={{ '--hue': roleHue[card.kind === 'text' ? 'prompt' : card.role], strokeWidth: 2.5 * u } as CSSProperties}
              />
            )
          )
        })}
      </svg>
      {/* Not a <button>: it holds a clip's scrubber, and its run button stands under it. */}
      <div
        role="button"
        tabIndex={-1}
        className={`focus-card main${choice ? '' : ' chosen'}`}
        style={placeStyle({ ...box, z: 0 }, 0)}
        aria-label={`当前：${p.name}`}
        aria-pressed={!choice}
        onClick={() => choose(null)}
      >
        <div className="card2d-media">
          {main}
          <RunOverlay store={store} id={id} run={run} />
          {chrome && run?.state === 'failed' && <FocusFailed store={store} id={id} run={run} actions={actions} />}
          {shown?.kind === 'video' && (
            // A click on it is for the clip that shows, which the card's own click would change.
            <span className="focus-play" onClick={(e) => e.stopPropagation()}>
              <icon.IconButton small label={stopped ? '播放' : '暂停'} onClick={() => setPaused(stopped ? null : shown.asset)}>
                <icon.Play playing={!stopped} />
              </icon.IconButton>
            </span>
          )}
        </div>
        {/* What is current is a result: before the first, as while a first run fails, only a step chosen has a tab. */}
        {chrome && (result || step) && (
          <span className="focus-tab">
            {step ? step.name : named ? '原图' : '当前'}
            {value && <span className="focus-value">{value}</span>}
          </span>
        )}
        {chrome && (
          <div className="focus-run">
            <FocusRun store={store} doc={doc} id={id} open={open} actions={actions} also={also} />
          </div>
        )}
        {!choice && open && ring('main')}
      </div>
      {layout.more && (
        <button
          type="button"
          className="focus-card more"
          style={placeStyle(layout.more, 0, faded(sceneGroups[HISTORY]?.cards.length ?? 0))}
          {...(deep && { 'aria-label': restWords, 'data-tip': restWords })}
          onClick={more}
        >
          {deep ? (
            // Undoes the camera's zoom and how small the card's place far back shows it, so it reads at its size there.
            <span className="focus-rest" style={{ zoom: (1 - (layout.more.z * zoom) / PERSPECTIVE) / zoom }}>
              +{rest}
            </span>
          ) : (
            restWords
          )}
        </button>
      )}
      {layout.cards.map((placed, g) =>
        placed.map((at, i) => {
          const card = sceneGroups[g]?.cards[i]
          if (!card) return null
          const picked = choice?.group === g && choice.card === i
          const { label, body, tab, hue, name, tip } = face(card, at)
          // In 3D, the chosen card stands forward; an older result comes out of the stack to its place in front of the picture.
          const out = picked && card.kind === 'result' && layout.lifted
          const lift = !picked || !deep || out ? 0 : LIFT * u
          // An older result's tab is its number, and the chips for what differs stand beside it, on the chosen one only,
          // so the stacked tabs and chips never overlap.
          const tabbed = tab ?? (picked && card.kind === 'result' ? label : null)
          return (
            <div
              key={`${g}:${i}`}
              role="button"
              tabIndex={-1}
              className={`focus-card ${card.kind}${picked ? ' chosen' : ''}`}
              style={placeStyle(out ? { ...out, w: at.w, h: at.h } : at, lift, {
                ...(hue !== undefined && { '--hue': hue }),
                ...(card.kind === 'result' && faded(i)),
              } as CSSProperties)}
              aria-label={label}
              aria-pressed={picked}
              onClick={() => choose({ group: g, card: i })}
            >
              {body}
              {card.kind === 'result'
                ? picked && (
                    <span className="focus-corner">
                      <DiffChips store={store} doc={doc} then={p.results[card.index]} now={p.results[p.current]} />
                      <span className="focus-tab">{tabbed}</span>
                    </span>
                  )
                : tabbed && <span className="focus-tab">{tabbed}</span>}
              {name && (
                <span className="focus-name" data-tip={tip} aria-description={tip}>
                  {name}
                </span>
              )}
              {picked && open && ring(`${g}:${i}`)}
            </div>
          )
        }),
      )}
    </div>
  )
})

/** Why each of the first groups (focus.ts) is greyed while it is empty, as 「状态：原因」: what would fill it. */
const EMPTY_GROUP = ['暂无输入：把别的图连进来', '暂无历史：再生成一次', '暂无编辑步骤：没有已启用的插件能编辑它']

/** The group of edit steps, by its place among the groups (focus.ts). */
const STEPS_GROUP = 2

/**
 * Group `i` of `focus` pressed, on the bar or by its key: its first card is chosen. An empty 编辑 group opens the editor
 * while the picture can be edited (`edit`), as E does, on a page that may edit (`mayEdit`), and on one that may only
 * look returns that it may not; another empty group chooses nothing and returns why it is empty.
 */
function pressGroup(focus: FocusView, i: number, edit: (() => void) | undefined, mayEdit: boolean): string | undefined {
  const { groups, choice, choose } = focus
  if (groups[i]?.cards.length) choose(chooseGroup(groups, choice, i))
  else if (i === STEPS_GROUP && !mayEdit) return ASK_TO_EDIT
  else if (i === STEPS_GROUP && edit) edit()
  else return EMPTY_GROUP[i]
  return undefined
}

/**
 * The bar along the bottom of the focus view: a group per button, its key, its name and how many it holds; over it,
 * while every group is empty, what fills them, in one sentence. Not after a failed run, whose reason under the picture
 * is what to read then. An empty group is greyed with why, except 编辑 while the picture can be edited (`edit`) on a
 * page that may edit: it opens the editor, as E does. On a page that may only look, an empty 编辑 is greyed as 仅查看.
 */
export function FocusBar({ store, focus, edit }: { store: Store; focus: FocusView; edit: (() => void) | undefined }) {
  const { groups, choice } = focus
  const failed = useStore(store, (s) => s.runs.get(focus.id)?.state === 'failed')
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  return (
    <nav className="focus-groups cluster" aria-label="聚焦分组">
      {!failed && groups.every((g) => !g.cards.length) && (
        <p className="focus-hint">把别的图连进来、再生成一次或按 E 加编辑步骤，它们会排在这张图周围。</p>
      )}
      {groups.map((g, i) => {
        const viewOnly = !g.cards.length && i === STEPS_GROUP && !mayEdit
        const opens = !g.cards.length && i === STEPS_GROUP && mayEdit && edit
        // Greyed with aria-disabled, as disabled would keep its tip from the pointer.
        const empty = !g.cards.length && !opens
        return (
          <button
            key={i}
            type="button"
            className={choice?.group === i ? 'on' : undefined}
            aria-pressed={choice?.group === i}
            aria-disabled={empty ? 'true' : undefined}
            data-tip={viewOnly ? ASK_TO_EDIT : empty ? EMPTY_GROUP[i] : undefined}
            onClick={() => void pressGroup(focus, i, edit, mayEdit)}
          >
            <kbd>{i + 1}</kbd>
            {g.name}
            {g.count > 0 && <CountBadge count={g.count} />}
            {viewOnly && (
              <span className="unavailable-badge" aria-hidden="true">
                <icon.Eye />
                <span className="unavailable-word">{BLOCKED.viewer}</span>
              </span>
            )}
          </button>
        )
      })}
    </nav>
  )
}
