/**
 * The focus view, drawn: the picture looked into and the cards of its groups (focus.ts) in the world, where
 * the camera's one transform tilts them with it, and the bar along the bottom that says which group is chosen. The
 * scene is built, laid out and decoded while its picture is selected on its own and only shown once it opens, so opening
 * it renders nothing new and the camera starts to turn in the next frame.
 */
import { memo, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import type { ProjectDocument } from '@picreation/core'
import { assetUrl, thumbUrl, type Contribution } from '@picreation/kernel/shared/api'
import {
  currentResult,
  freshness,
  inputEdges,
  readImage,
  roleName,
  shownResult,
  stepChain,
  stillOf,
  type ImageParams,
} from '@picreation/kernel/shared/image'
import { roleHue } from '@picreation/kernel/shared/roles'
import { readText } from '@picreation/kernel/shared/text'
import { steppedWidth } from '@picreation/kernel/shared/thumbs'
import * as act from '../actions'
import type { ModelPick } from '../actions'
import { motionOff } from '../motion'
import { PluginMount } from '../plugins/PluginMount'
import { useWhenContext, visible } from '../registry'
import { holds, useStore, type Store } from '../store'
import * as icon from '../icons'
import { modelTitle } from '../labels'
import { CountBadge } from '../ui/labels'
import type { Rect } from './camera'
import { CancelRun, choosePlace, RunGo, runOrFix, type CardActions } from './CardControls'
import { diffChips, diffLine, diffName, differences, type DiffKind } from './differences'
import type { StepKinds } from './EditLayer'
import { Clip } from './ImageNode'
import { RunOverlay } from './NodeCard'
import { othersOf } from './RecipeBar'
import {
  cardKey,
  chooseGroup,
  findCard,
  focusCamera,
  focusGroups,
  focusLayout,
  HISTORY,
  LIFT,
  type FocusCard,
  type FocusChoice,
  type FocusGroup,
  type FocusLayout,
  type Placed,
  stepChoice,
} from './focus'
import type { FocusFrame } from './hooks/useCameraBinding'
import { useView, type View } from './view'

/** A picture's focus view as the canvas holds it: its groups, where their cards sit, the camera's way in, and the card chosen. */
export interface FocusView {
  id: string
  rect: Rect
  groups: FocusGroup[]
  layout: FocusLayout
  frame: FocusFrame
  choice: FocusChoice | null
  choose(choice: FocusChoice | null): void
  /** The camera's zoom once the view is open, which the cards' thumbnails are loaded for. */
  zoom: number
}

/**
 * The focus view of picture `id` at `rect`, or null without one. `inspector` says whether the inspector shows, whose
 * part of the window the camera keeps the view out of. `shown` says whether the view is open, or flattened into the
 * editor it comes back from. The card chosen goes back to none for another picture, and once the view is left, so it
 * opens again on the picture itself.
 */
export function useFocusView({
  store,
  view,
  doc,
  id,
  rect,
  inspector,
  shown,
}: {
  store: Store
  view: View
  doc: ProjectDocument
  id: string | null
  rect: Rect | null
  inspector: boolean
  shown: boolean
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
  // Reduced motion keeps the view flat, as the 3D view turned off does: a cut into a tilted scene is the harder to follow.
  const tilted = useStore(store, (s) => s.preferences.depthView) && !motionOff()
  const viewport = useView(view, (v) => v.viewport)
  // The card chosen is kept as what it stands for, so a result made current or a step added moves no choice onto
  // another card; one no longer in the view is no choice.
  const [chosen, setChosen] = useState<{ id: string; key: string | null }>({ id: '', key: null })
  useEffect(() => {
    if (!shown) setChosen({ id: '', key: null })
  }, [shown])
  const groups = useMemo(() => (id ? focusGroups(doc, id, cards) : []), [doc, id, cards])
  // `rect` is a new object on every render of the canvas; its values are what count.
  const placed = rect !== null
  const [x, y, w, h] = rect ? [rect.x, rect.y, rect.w, rect.h] : [0, 0, 0, 0]
  const choice = useMemo(() => (chosen.id === id ? findCard(groups, chosen.key) : null), [chosen, id, groups])
  // Only an older result chosen takes room beside the picture, so the camera moves over to it as it is picked and back
  // once it is put down, and the view with none chosen stays centred on the picture and its stack.
  const olderChosen = choice?.group === HISTORY
  const layout = useMemo(() => focusLayout({ x, y, w, h }, groups, tilted, olderChosen), [x, y, w, h, groups, tilted, olderChosen])
  const frame = useMemo<FocusFrame | null>(
    () =>
      id
        ? {
            node: id,
            centre: { x: x + w / 2, y: y + h / 2 },
            to: (vp) => focusCamera(layout, { x: x + w / 2, y: y + h / 2 }, vp, inspector, tilted),
            tilted,
          }
        : null,
    [id, x, y, w, h, layout, inspector, tilted],
  )
  // One object while nothing it holds changes, so the scene, which is memoised, draws again only then.
  return useMemo(
    () =>
      id && placed && frame && groups.length
        ? {
            id,
            rect: { x, y, w, h },
            groups,
            layout,
            frame,
            choice,
            choose: (next: FocusChoice | null) => {
              const card = next && groups[next.group]?.cards[next.card]
              setChosen({ id, key: card ? cardKey(card) : null })
            },
            zoom: frame.to(viewport).z,
          }
        : null,
    [id, placed, x, y, w, h, groups, layout, frame, choice, viewport],
  )
}

/**
 * What the keys do in focus view `focus`: choose group `i`, step `by` through the chosen group's cards (from group
 * `start` with none chosen), and take the card chosen: an older result becomes the current one where the page may
 * edit, and a step opens in the editor (`edit`).
 */
export function focusKeysOf(focus: FocusView, { mayEdit, edit }: { mayEdit: boolean; edit(id: string, step: string): void }) {
  return {
    group: (i: number) => focus.choose(chooseGroup(focus.groups, focus.choice, i)),
    step: (by: -1 | 1, start: number) => focus.choose(stepChoice(focus.groups, focus.choice, by, start)),
    use: () => {
      const card = focus.choice && focus.groups[focus.choice.group]?.cards[focus.choice.card]
      if (card?.kind === 'result' && mayEdit) void act.setCurrent(focus.id, card.index)
      else if (card?.kind === 'step') edit(focus.id, card.step)
    },
  }
}

const DIFF_ICON: Record<DiffKind, () => ReactNode> = {
  prompt: icon.Text,
  model: icon.Models,
  seed: icon.Dice,
  size: icon.Viewfinder,
  inputs: icon.Link,
  settings: icon.Settings,
}

/**
 * The chips on the chosen older result's corner for what it was made with differently from the current result, at most
 * three, each with its icon and name; its values then and now in the app's tip over it. Only the chosen card carries
 * them, as only it carries its number: on every card of the stack they stood over one another.
 */
function DiffChips({ store, doc, p, index }: { store: Store; doc: ProjectDocument; p: ImageParams; index: number }) {
  // The models' names only label the tips, so they are read as they are, not followed: the scene draws again for none.
  const { backend, models } = store.state
  const diffs = differences(p.results[index], p.results[p.current], {
    model: (r) => modelTitle(backend, models.models, r),
    node: (n) => readImage(doc.nodes[n])?.name ?? '未命名',
  })
  if (!diffs.length) return null
  const chips = diffChips(diffs)
  const named = new Set(chips.flatMap((c) => ('kind' in c ? [c.kind] : [])))
  const tip = (shown: (kind: DiffKind) => boolean) =>
    diffs
      .filter((d) => shown(d.kind))
      .map(diffLine)
      .join('；')
  return (
    <span className="focus-diffs" aria-label="不同之处">
      {chips.map((chip) => {
        if ('more' in chip)
          return (
            <span key="more" className="focus-diff" data-tip={tip((k) => !named.has(k))}>
              +{chip.more}
            </span>
          )
        const Icon = DIFF_ICON[chip.kind]
        return (
          <span key={chip.kind} className="focus-diff" data-tip={tip((k) => k === chip.kind)}>
            <Icon />
            {diffName[chip.kind]}
          </span>
        )
      })}
    </span>
  )
}

/**
 * The run button of picture `id` in its focus view, under the picture as on its card, and the only one of the view: the
 * inspector's foot says only what a run takes. In its place, a run that waits or is under way is cancelled by a button
 * that says so, as the view has the room. A run that waits on where it runs opens the inspector's 运行于 chooser, as the
 * inspector's own button did; one that lacks a file or plugin opens its 缺 N 项 menu.
 */
function FocusRun({
  store,
  doc,
  id,
  actions,
  also,
}: {
  store: Store
  doc: ProjectDocument
  id: string
  actions: CardActions
  also: ModelPick[] | undefined
}) {
  const run = useStore(store, (s) => s.runs.get(id))
  const mayRun = useStore(store, (s) => holds(s, 'run'))
  const backend = useStore(store, (s) => s.backend)
  const needing = useState(false)
  const p = readImage(doc.nodes[id])
  if (!p?.recipe || !mayRun) return null
  if (run?.state === 'running' || run?.state === 'queued') return <CancelRun id={id} run={run} actions={actions} worded />
  const roles = inputEdges(doc, id).map((e) => e.role)
  return (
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
}: {
  store: Store
  doc: ProjectDocument
  focus: FocusView
  open: boolean
  /**
   * Its picture is in the editor: the groups around the picture slide out of the window as the camera untilts, and stay
   * out, hidden, until Esc opens the view again and they slide back.
   */
  leaving: boolean
  kinds: StepKinds
  /** Reviews every result of the picture, the ones not drawn behind it too. */
  more(): void
  actions: CardActions
  /** The other models the picture's 对比 picked, which its run makes it with too. */
  also: ModelPick[] | undefined
}) {
  const { id, rect, groups, layout, choice, choose, zoom } = focus
  const scene = useRef<HTMLDivElement>(null)
  const run = useStore(store, (s) => s.runs.get(id))
  // The clip the person paused, by its file: it plays in the view until paused, and another clip shown plays again.
  const [paused, setPaused] = useState<string | null>(null)
  // Hidden, the scene's pictures are fetched but decoded only as they first show, in the opening frames; decoding them
  // now keeps that out. Only a head start: a picture that cannot be decoded shows, once open, as it would anyway.
  useEffect(() => {
    if (open) return
    for (const image of scene.current?.querySelectorAll('img') ?? []) image.decode().catch(() => undefined)
  }, [open, focus])
  const p = readImage(doc.nodes[id])
  if (!p) return null
  const u = rect.w / 420
  const still = motionOff()
  const shown = shownResult(p)
  const stopped = shown !== undefined && paused === shown.asset
  // A clip plays in the view, as on its card, with its scrubber; a picture shows its full file.
  const main =
    shown?.kind === 'video' ? (
      <Clip
        key={shown.asset}
        result={shown}
        name={p.name}
        small={false}
        playing={open && !choice && !stopped}
        hidden={false}
        src={assetUrl}
      />
    ) : (
      shown && <img src={assetUrl(shown.asset)} alt="" draggable={false} />
    )
  const thumb = (asset: string, w: number) => thumbUrl(asset, steppedWidth(w * zoom, window.devicePixelRatio) ?? 1024)
  const links = stepChain(p)
  const ring = (key: string) => still && <span key={key} className="focus-ring" aria-hidden="true" />

  const face = (card: FocusCard, at: Placed): { label: string; body: ReactNode; tab?: ReactNode; hue?: number; name?: ReactNode } => {
    switch (card.kind) {
      case 'input': {
        const source = readImage(doc.nodes[card.from])
        const r = source && shownResult(source)
        const s = r && stillOf(r)
        const strength = card.role === 'init' ? p.recipe?.strength : card.role === 'control' ? p.recipe?.control.strength : undefined
        return {
          label: `${roleName[card.role]}：${source?.name ?? '未命名'}`,
          body: s && <img src={thumb(s, at.w)} alt="" draggable={false} />,
          tab: (
            <>
              {roleName[card.role]}
              {strength !== undefined && <span className="focus-value">{strength.toFixed(2)}</span>}
            </>
          ),
          hue: roleHue[card.role],
        }
      }
      case 'text': {
        const text = readText(doc.nodes[card.from])
        return {
          label: `文本：${text?.name ?? '未命名'}`,
          body: <p className="focus-words">{text?.text}</p>,
          tab: '文本',
          hue: roleHue.prompt,
        }
      }
      case 'result': {
        const r = p.results[card.index]
        const s = r && stillOf(r)
        return { label: `第 ${card.index + 1} 张`, body: s && <img src={thumb(s, at.w)} alt="" draggable={false} /> }
      }
      case 'step': {
        const link = links.find((l) => l.step.id === card.step)
        const s = link?.output && stillOf(link.output)
        const name = link ? (kinds.get(link.step.kind)?.data.name ?? link.step.kind) : ''
        const state = !link?.step.on ? 'off' : link.fresh ? 'ok' : 'stale'
        return {
          label: name,
          body: s ? <img src={thumb(s, at.w)} alt="" draggable={false} /> : <span className="focus-empty" />,
          name: (
            <>
              <span className={`focus-state ${state}`} aria-hidden="true" />
              {name}
            </>
          ),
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

  // The current result before its edit steps: the start of the bottom row, and what the seed on the picture's tab made.
  const result = currentResult(p)
  // While a run's preview stands over the picture, the tab is that run's: its seed is the recipe's, or drawn as it ends.
  const previewing = run?.state === 'running' && run.preview !== undefined
  const seed = previewing ? (p.recipe?.seed ?? '随机') : result?.made?.seed
  const baseStill = result && stillOf(result)
  return (
    <div
      ref={scene}
      className={`focus-scene${open ? ' open' : ''}${leaving ? ' leaving' : ''}`}
      // Its tabs and names keep at least the size they have at 100 %: at the view's own zoom, a small window shrank their
      // 12 px text to 6. The run button, a control, keeps the size it has on a card at 100 % (--control).
      style={{ '--away': `${3 * rect.w}px`, '--ui': Math.max(1, 1 / zoom), '--control': 1 / zoom } as CSSProperties}
      aria-hidden={!open}
    >
      <svg className="focus-wires" width="1" height="1" aria-hidden="true">
        {layout.cards[0]?.map((at, i) => {
          const card = groups[0]?.cards[i]
          const to = { x: rect.x, y: rect.y + (rect.h * (i + 1)) / ((layout.cards[0]?.length ?? 0) + 1) }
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
        style={placeStyle({ ...rect, z: 0 }, 0)}
        aria-label={`当前：${p.name}`}
        aria-pressed={!choice}
        onClick={() => choose(null)}
      >
        <div className="card2d-media">
          {main}
          <RunOverlay store={store} id={id} run={run} />
          {shown?.kind === 'video' && (
            <span className="focus-play">
              <icon.IconButton small label={stopped ? '播放' : '暂停'} onClick={() => setPaused(stopped ? null : shown.asset)}>
                <icon.Play playing={!stopped} />
              </icon.IconButton>
            </span>
          )}
        </div>
        <span className="focus-tab">
          当前
          {seed !== undefined && <span className="focus-value">种子 {seed}</span>}
        </span>
        <div className="focus-run">
          <FocusRun store={store} doc={doc} id={id} actions={actions} also={also} />
        </div>
        {!choice && open && ring('main')}
      </div>
      {layout.more && (
        <button type="button" className="focus-card more" style={placeStyle(layout.more, 0)} onClick={more}>
          还有 {(groups[1]?.count ?? 0) - (groups[1]?.cards.length ?? 0)} 张
        </button>
      )}
      {layout.base && (
        // The result its steps start from is the picture's own, as made: choosing it chooses the picture, whose recipe
        // made it, as every other card here is chosen by a click.
        <button
          type="button"
          className="focus-card step base"
          style={placeStyle(layout.base, 0)}
          aria-label="原图"
          onClick={() => choose(null)}
        >
          {baseStill && <img src={thumb(baseStill, layout.base.w)} alt="" draggable={false} />}
          <span className="focus-name">原图</span>
        </button>
      )}
      {layout.cards.map((placed, g) =>
        placed.map((at, i) => {
          const card = groups[g]?.cards[i]
          if (!card) return null
          const picked = choice?.group === g && choice.card === i
          const { label, body, tab, hue, name } = face(card, at)
          // Tilted, the chosen card stands forward; an older result comes out of the stack to its place in front of the picture.
          const out = picked && card.kind === 'result' && layout.lifted
          const lift = !picked || !focus.frame.tilted || out ? 0 : LIFT * u
          // An older result's tab is its number, and the chips for what differs stand beside it, on the chosen one only,
          // so the stacked tabs and chips never overlap.
          const tabbed = tab ?? (picked && card.kind === 'result' ? label : null)
          return (
            <div
              key={`${g}:${i}`}
              role="button"
              tabIndex={-1}
              className={`focus-card ${card.kind}${picked ? ' chosen' : ''}`}
              style={placeStyle(out ? { ...out, h: at.h } : at, lift, hue === undefined ? undefined : ({ '--hue': hue } as CSSProperties))}
              aria-label={label}
              aria-pressed={picked}
              onClick={() => choose({ group: g, card: i })}
            >
              {body}
              {card.kind === 'result'
                ? picked && (
                    <span className="focus-corner">
                      <DiffChips store={store} doc={doc} p={p} index={card.index} />
                      <span className="focus-tab">{tabbed}</span>
                    </span>
                  )
                : tabbed && <span className="focus-tab">{tabbed}</span>}
              {name && <span className="focus-name">{name}</span>}
              {picked && open && ring(`${g}:${i}`)}
            </div>
          )
        }),
      )}
    </div>
  )
})

/**
 * The bar along the bottom of the focus view: a group per button, its key, its name and how many it holds; over it,
 * while every group is empty, what fills them.
 */
export function FocusBar({ focus }: { focus: FocusView }) {
  const { groups, choice, choose } = focus
  return (
    <nav className="focus-groups cluster" aria-label="聚焦分组">
      {groups.every((g) => !g.cards.length) && (
        <p className="focus-hint">把别的图连到这张图上，它们会排在左边；再生成一次，旧的结果排在后面；按 E 加编辑步骤，它们排在下面。</p>
      )}
      {groups.map((g, i) => (
        <button
          key={i}
          type="button"
          className={choice?.group === i ? 'on' : undefined}
          aria-pressed={choice?.group === i}
          disabled={!g.cards.length}
          onClick={() => choose(chooseGroup(groups, choice, i))}
        >
          <kbd>{i + 1}</kbd>
          {g.name}
          {g.count > 0 && <CountBadge count={g.count} />}
        </button>
      ))}
    </nav>
  )
}
