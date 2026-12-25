/**
 * The node cards of the canvas. A card is a bordered box with its title row above it: the media on top and the prompt under it, and the state of its run on the media whatever else it shows; a text's card holds only its words. A card reads
 * its own node and run from the store, so a change to one node draws that card again and no other; how much of it is
 * drawn, its `tier`, comes from NodesLayer, which changes it only once a zoom settles.
 */
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react'
import { assetUrl, previewUrl, thumbUrl, type RunState } from '@picreation/kernel/shared/api'
import type { Presence } from '@picreation/kernel/shared/auth'
import { onColab } from '@picreation/kernel/shared/calls/colab'
import {
  currentResult,
  fitChange,
  inputSlot,
  modelInputs,
  money,
  offersFor,
  placeOf,
  PROMPT,
  promptOf,
  readImage,
  shownResult,
  stepChain,
  storedTextMode,
  takes,
  type Freshness,
  type ImageParams,
  type Offering,
  type Role,
} from '@picreation/kernel/shared/image'
import { CARD_CHROME } from '@picreation/kernel/shared/layout'
import { stillOf } from '@picreation/kernel/shared/media'
import { pluginOf } from '@picreation/kernel/shared/nodeTypes'
import type { ShownPlaces } from '@picreation/kernel/shared/places'
import { roleHue } from '@picreation/kernel/shared/roles'
import { withoutSetting } from '@picreation/kernel/shared/shotPlaces'
import { staleSteps, stepsOf, type Link } from '@picreation/kernel/shared/steps'
import { composePrompt, NOTE, readText, readWords, textBox, TEXT_WORDS } from '@picreation/kernel/shared/text'
import type { ThumbWidth } from '@picreation/kernel/shared/thumbs'
import { recipeTriggers } from '@picreation/kernel/shared/triggers'
import { AgentMark } from '../agent/AgentMark'
import * as act from '../actions'
import {
  Alert,
  CancelButton,
  ChevronDown,
  Close,
  Film,
  Generate,
  Heart,
  Note as NoteGlyph,
  Pencil,
  Picture,
  Plugin,
  Settings,
  Text as TextGlyph,
} from '../icons'
import { hueOf } from '../chrome/Header'
import { RenameField } from '../chrome/ViewMenu'
import { StartProgress } from '../firstRun/start'
import { useHover } from '../hover'
import { isTyping } from '../keys'
import { modelTitle, tierName } from '../labels'
import { PluginMount } from '../plugins/PluginMount'
import { useEditSteps } from '../registry'
import { Said } from '../said'
import { holds, useStore, type Store } from '../store'
import { BLOCKED, Stat, Unavailable } from '../ui/labels'
import type { Rect } from './camera'
import type { Draft, ModelPick } from '../actions'
import {
  BusyRun,
  CardInputs,
  chooseModel,
  ControlRow,
  DraftGo,
  draftText,
  newEstimate,
  Failed,
  isUnanswered,
  LacksMenu,
  LikeButton,
  OVER_STYLE,
  PanelButton,
  PromptField,
  PromptWith,
  placeStop,
  ResultsStrip,
  stripFits,
  runOrFix,
  SoloControls,
  Stopped,
  unsupported,
  useLacks,
  useNeeding,
  useStopped,
  type CardActions,
  type LeftOut,
  type LinkedInput,
} from './CardControls'
import { Chip, Text } from './controls'
import { useStepChecks } from './EditLayer'
import { Clip, PulseRing, seeThrough, useDecodedSrc, type DropZones } from './ImageNode'
import type { Tier } from './lod'
import { MissingWhy } from './MissingNode'
import { placeName, runBlocker, type PlaceBlocker } from './ModelPicker'
import {
  CompareMenu,
  DurationItems,
  FpsItems,
  othersOf,
  OutputItems,
  outputsOf,
  LATE,
  madeCount,
  overdue,
  PAUSED,
  phaseOf,
  type QueuePlace,
  SeedItems,
  SizeItems,
  staleWhy,
  startsInText,
  TierItems,
  Triggers,
  useQueuePlace,
  useRefusedPick,
  waiting,
  waitText,
} from './RecipeBar'
import type { NodeTypeView } from './nodeTypes'
import { InputPorts } from './Ports'
import { runLook } from './runLook'
import { Instead } from './RunStatus'
import { blockerWords, type RunStep } from './stepState'
import { updateOnCard } from '../film/settingPictures'
import { useCast } from './hooks/useCast'
import { useRunStep } from './hooks/useCheck'
import { DRAFT, ownWordsShown, type NotMade } from './hooks/useDraft'
import { useNewPicture } from './hooks/useNewPicture'
import type { SaidCost } from './prices'
import type { Pulse } from './view'
import { portName, readInputs } from './wires'

/**
 * World px above a card's media that its title row takes at `full`, the row, 20, and the gap under it, 8; and under it
 * that its prompt takes, one 20 px line and its padding. New cards are placed clear of the others by these.
 */
const { top: TITLE_ROW, bottom: PROMPT_ROW } = CARD_CHROME
/** World px around a card's box that its outline, port and the results peeking out behind it reach into. */
const REACH = { x: 30, y: 10 }

/** The world box a card at `tier` takes with its media on `rect`: with its title row above and its prompt below. */
export function cardBox(rect: Rect, tier: Tier): Rect {
  const above = tier === 'full' ? TITLE_ROW : tier === 'compact' ? 2 * TITLE_ROW : 0
  const below = tier === 'full' ? PROMPT_ROW : 0
  return { x: rect.x, y: rect.y - above, w: rect.w, h: rect.h + above + below }
}

/**
 * The world box card `el`, at `tier` with its media on `rect`, takes with all it draws now: a selected or hovered card's
 * control row grows it past `cardBox`. Its height is measured, which a transform does not change.
 */
export function drawnBox(el: HTMLElement | null, rect: Rect, tier: Tier): Rect {
  const box = cardBox(rect, tier)
  return el ? { ...box, h: Math.max(box.h, el.offsetHeight - 2 * REACH.y) } : box
}

/**
 * Where a card is drawn: its wrapper takes in everything the card paints, so it can contain its own layout and paint,
 * and lets the pointer through outside the card itself. `--w`, the card's width, sizes what a block and a dot show,
 * which must still read on screen at the zoom they are drawn at; `--seen` is the hue of `seenBy`, who has it selected.
 */
function placed(rect: Rect, tier: Tier, seenBy?: Presence): CSSProperties {
  const box = cardBox(rect, tier)
  return {
    transform: `translate(${box.x - REACH.x}px, ${box.y - REACH.y}px)`,
    width: box.w + 2 * REACH.x,
    padding: `${REACH.y}px ${REACH.x}px`,
    '--w': `${rect.w}px`,
    ...(seenBy && { '--seen': hueOf(seenBy.principalId) }),
  } as CSSProperties
}

/**
 * The name of someone else who has the card selected, above its title in their colour, beside the dashed outline the
 * card's `seen` class draws (design §9). Edits are last-writer-wins, so this is the only warning before one person's
 * change overwrites the other's.
 */
function SeenTag({ by }: { by: Presence | undefined }) {
  return by ? <span className="card2d-seen">{by.name}</span> : null
}

/** Whether two objects hold the same values under the same keys. */
function sameFields(a: object, b: object): boolean {
  const keys = Object.keys(a) as (keyof typeof a)[]
  return keys.length === Object.keys(b).length && keys.every((k) => Object.is(a[k], b[k]))
}

/**
 * A card's rect, and an other card's view of its type, are new objects on every render of the layer; a card draws again
 * only when one of their values changes.
 */
function sameProps<P extends { rect: Rect }>(a: P, b: P): boolean {
  return (Object.keys(a) as (keyof P)[]).every((k) =>
    k === 'rect' || k === 'view' ? sameFields(a[k] as object, b[k] as object) : Object.is(a[k], b[k]),
  )
}

/**
 * The title row above a card: what it is, its name, and its badges at the end. With `rename`, the card's name is a
 * field while the store asks to rename it (`renameNode`), which a double-click on the name does (usePointerGestures).
 * Not `titled`, it keeps its room and its warnings but draws nothing else (`Drawn`).
 */
function TitleRow({
  icon,
  name,
  rename,
  renaming = false,
  titled = true,
  children,
}: {
  icon: ReactNode
  name: string
  rename?: { store: Store; id: string }
  /** A requested rename keeps the title visible even when this level of detail normally hides it. */
  renaming?: boolean
  titled?: boolean
  children?: ReactNode
}) {
  return (
    <div className={titled || renaming ? 'card2d-title' : 'card2d-title untitled'}>
      {icon}
      <span className="card2d-name">{rename ? <CardName {...rename} name={name} /> : name}</span>
      {children}
    </div>
  )
}

/** Node `id`'s name, or the field it is renamed in: Enter or leaving it keeps the name, Esc the old one. */
function CardName({ store, id, name }: { store: Store; id: string; name: string }) {
  const renaming = useStore(store, (s) => s.renameNode === id)
  if (!renaming) return name
  return (
    <RenameField
      name={name}
      label="名称"
      done={(next) => {
        store.set({ renameNode: null })
        if (next && next !== name) act.rename(store, id, next)
      }}
    />
  )
}

/**
 * What a run is doing, or where it waits, on the media's corner; nothing while no run is under way or failed. Its
 * place in the queue is words, 第 2 位, as a round badge would read as a count, such as the ×N of a run that makes
 * `count` pictures, which a run under way shows beside what it is doing.
 */
function RunBadge({
  run,
  step,
  queue,
  count,
  starting,
}: {
  run: RunState | undefined
  /** The edit step the run is on (`useRunStep`), which it names in place of the engine's phase. */
  step: RunStep | undefined
  queue: QueuePlace | null
  count: number
  /** What it waits for on this page before it is asked for (`State.starting`). */
  starting: string | undefined
}) {
  // Held after a restart, it waits for the person, not for its turn: it has no place in the queue.
  if (run?.state === 'queued' && run.paused)
    return (
      <span className="card2d-state" data-tip={PAUSED}>
        已暂停
      </span>
    )
  // One a platform queues is under way in the app's queue, so it has no place in it.
  if (waiting(run))
    return (
      <span className="card2d-state" data-tip={starting && `排队中：${starting}`}>
        {waitText(run)}
        {queue && (
          <span className="card2d-eta" data-tip={`排队位置：${queue.position}`}>
            第 {queue.position} 位
          </span>
        )}
        {queue?.startsIn !== undefined && <span className="card2d-eta">{startsInText(queue.startsIn)}开始</span>}
      </span>
    )
  if (run?.state === 'failed')
    return run.interrupted ? (
      <span className="card2d-state waits" data-tip={run.message}>
        <span>{run.message.startsWith('已中断') ? run.message : `已中断：${run.message}`}</span>
      </span>
    ) : (
      <span className="card2d-state failed" data-tip={run.message}>
        失败
      </span>
    )
  if (run?.state !== 'running') return null
  if (run.waits)
    return (
      <span className="card2d-state running waits" data-tip={run.waits.why}>
        <span>{run.waits.why}</span>
      </span>
    )
  const left = (step ?? run).etaSeconds
  const eta = left !== undefined && left >= 1 ? Math.ceil(left) : null
  const late = overdue(run, left)
  const made = madeCount(run, count)
  return (
    <span className="card2d-state running">
      {phaseOf(run, step)}
      {made !== undefined && (
        <span className="card2d-eta" data-tip={`数量 ${made}`}>
          ×{made}
        </span>
      )}
      <b>{Math.round(run.progress * 100)}%</b>
      {eta !== null && <span className="card2d-eta">约 {eta} 秒</span>}
      {late && <span className="card2d-eta">{LATE}</span>}
    </span>
  )
}

/**
 * The badge of a run at `compact`, where its words, drawn at the world's scale, would be a few px tall: a dot in the
 * state's colour, which says the words in its tip, as a warning in the title row does there.
 */
function RunDot({
  run,
  step,
  queue,
  starting,
}: {
  run: RunState | undefined
  step: RunStep | undefined
  queue: QueuePlace | null
  starting: string | undefined
}) {
  if (!run || (run.state !== 'queued' && run.state !== 'running' && run.state !== 'failed')) return null
  const look = runLook(run)
  const state = look === 'running' && waiting(run) ? 'queued' : look
  const said =
    run.state === 'failed'
      ? run.interrupted
        ? run.message
        : `失败：${run.message}`
      : look === 'paused'
        ? PAUSED
        : run.state === 'running' && state !== 'queued'
          ? (run.waits?.why ?? (isUnanswered(run) ? phaseOf(run) : `${phaseOf(run, step)} ${Math.round(run.progress * 100)}%`))
          : `${waitText(run)}${queue ? `：第 ${queue.position} 位` : starting ? `：${starting}` : ''}`
  return <span className={`card2d-state dot ${state}`} role="img" aria-label={said} data-tip={said} />
}

/**
 * The state of picture `id`'s run over its media, on its card and in its focus view alike, as design §3 keeps it always
 * visible: the live preview, the badge, under it what the person may press instead of waiting for an engine to start
 * (`Instead`), clear of the run's stop, and the progress along the bottom. The badge is in words; a `dot` on a card at
 * `compact`; and none on a card too narrow on screen for its title to read (`Drawn`), where the bar alone says it.
 */
export function RunOverlay({
  store,
  id,
  run: last,
  badge = 'words',
}: {
  store: Store
  id: string
  run: RunState | undefined
  badge?: 'words' | 'dot' | null
}) {
  const starting = useStore(store, (s) => s.starting.get(id))
  const run: RunState | undefined = starting === undefined ? last : { node: id, state: 'queued', kind: 'generate' }
  const queue = useQueuePlace(store, id)
  const count = useStore(store, (s) => readImage(s.doc.nodes[id])?.recipe?.count ?? 1)
  const step = useRunStep(store, id, run)
  return (
    <>
      {run?.state === 'running' && run.preview && (
        <img className="card2d-preview" src={previewUrl(id, run.preview)} alt="" draggable={false} />
      )}
      {badge === 'words' && <RunBadge run={run} step={step} queue={queue} count={count} starting={starting} />}
      {badge === 'dot' && <RunDot run={run} step={step} queue={queue} starting={starting} />}
      {badge === 'words' && run?.state === 'running' && run.waits && (
        // On the picture's card, whose click chooses it.
        <span className="card2d-instead" onClick={(e) => e.stopPropagation()}>
          <Instead store={store} id={id} run={run} />
        </span>
      )}
      {(run?.state === 'running' || run?.state === 'queued') && (
        <span className="card2d-progress">
          <i style={{ width: `${run.state === 'running' && !waiting(run) ? Math.round(run.progress * 100) : 0}%` }} />
        </span>
      )}
    </>
  )
}

interface CardProps {
  store: Store
  id: string
  /** Where the media is, in the world: the node's box. The title row is drawn above it and the prompt below. */
  rect: Rect
  tier: Tier
  /** Its title row says its name (`Drawn`); true unless it is held while too narrow on screen to read it. */
  titled?: boolean
  /** The width of thumbnail the media loads, or null for its full file. */
  thumb: ThumbWidth | null
  selected: boolean
  /** It is the one thing selected: its prompt is a field, and its control row, results and run button show. */
  solo: boolean
  freshness: Freshness
  /** A line or file being dragged onto it: the port it snaps to, and why each port would refuse it. */
  drop: DropZones | null
  /** The lines into it, as `inputsByNode` puts them. */
  wired: string
  /** It feeds another picture. */
  feeds: boolean
  /** While a wire is drawn: the ports it may land on here, space-separated; null while none is drawn. */
  takes: string | null
  /** It cannot take what is being connected, so it steps back. */
  away: boolean
  /** The flash that says "here" (navigation.ts), while it has one. */
  pulse: Pulse | null
  /** A search is open that does not find it. */
  dimmed: boolean
  /** Someone else with the project open who has it selected. */
  seenBy?: Presence | undefined
  actions: CardActions
  /** For the one selected: the other models its bar picked to make it with too, which its run makes it with. */
  also?: ModelPick[] | undefined
}

/** The look of a card's run (`runLook`), as a class: a block's bar and a dot's ring take its colour. */
const runClass = (run: RunState | undefined): string => (run ? ` ${runLook(run)}` : '')

/**
 * The results a run of several of picture `p` just made, which its card shows two by two until the person picks one or
 * moves on: until another result is shown or its results change, or until the card, selected, is left. A run makes them
 * the newest and shows the first of them; results an undo brings back, with no run of the card since, show none.
 * Returns them, by index, and how to stop showing them.
 */
function useJustMade(p: ImageParams | null, run: RunState | undefined, selected: boolean): [number[], () => void] {
  const [made, setMade] = useState<number[]>([])
  const count = p?.results.length ?? 0
  const current = p?.current ?? 0
  const before = useRef({ count, current, ran: false, selected })
  const going = run?.state === 'running' || run?.state === 'queued'
  useEffect(() => {
    const was = before.current
    if (going) was.ran = true
    if (count !== was.count || current !== was.current) {
      const ran = was.ran && count - was.count > 1 && current === was.count
      setMade(ran ? Array.from({ length: count - was.count }, (_, i) => was.count + i) : [])
      Object.assign(was, { count, current, ran: going })
    } else if (was.selected && !selected) setMade([])
    was.selected = selected
  }, [count, current, going, selected])
  return [made, () => setMade([])]
}

/**
 * The results of a run of several, two by two in the place of the card's picture: a click on one shows it, as 设为当前
 * does, and ends the overview, selecting the card unless it is already. A page that may only view cannot change what
 * the picture shows, so there a click ends the overview alone: the canvas leaves a press on a button to the button, and
 * cells that took none would keep the overview with no way out. The one the picture shows is named as the picture,
 * since it is the picture still. `src` is the address the card loads its pictures at.
 */
function JustMade({
  id,
  p,
  made,
  mayEdit,
  src,
  done,
}: {
  id: string
  p: ImageParams
  made: number[]
  mayEdit: boolean
  src(asset: string): string
  done(): void
}) {
  const pick = (index: number) => {
    if (mayEdit && index !== p.current) void act.setCurrent(id, index)
    done()
  }
  return (
    <div className={`card2d-overview${mayEdit ? ' picks' : ''}`} role="group" aria-label="这次生成的结果">
      {made.map((index) => {
        const r = p.results[index]
        const still = r && stillOf(r)
        return (
          <button
            key={index}
            className={index === p.current ? 'current' : undefined}
            aria-label={`第 ${index + 1} ${r?.kind === 'video' ? '段' : '张'}`}
            data-tip={mayEdit ? '设为当前' : undefined}
            onClick={() => pick(index)}
          >
            {still && <img src={src(still)} alt={index === p.current ? p.name : ''} draggable={false} />}
          </button>
        )
      })}
    </div>
  )
}

function PictureCardView(props: CardProps) {
  const {
    store,
    id,
    rect,
    tier,
    titled = true,
    thumb,
    selected,
    solo,
    freshness,
    drop,
    wired,
    feeds,
    takes: dragTakes,
    away,
    pulse,
    dimmed,
    seenBy,
    actions,
    also,
  } = props
  const node = useStore(store, (s) => s.doc.nodes[id])
  const run = useStore(store, (s) => s.runs.get(id))
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const mayRun = useStore(store, (s) => holds(s, 'run'))
  const renaming = useStore(store, (s) => s.renameNode === id)
  const p = useMemo(() => readImage(node), [node])
  // Its own prompt or the words of the shot it follows, which change without the card.
  const words = useStore(store, (s) => (p ? promptOf(s.doc, id, p.recipe).text : ''))
  const result = p && shownResult(p)
  const clip = result?.kind === 'video' ? result : undefined
  const still = clip ? clip.poster : result?.asset
  const src = (asset: string) => (thumb ? thumbUrl(asset, thumb) : assetUrl(asset))
  // A dot shows no picture, so it loads none.
  const served = still && tier !== 'dot' ? src(still) : undefined
  // One just brought in shows as the page has it until then.
  const shown = useDecodedSrc(still, served, served && (act.inMemory(still) ?? served))
  useEffect(() => {
    if (still && shown === served) act.seenFromKernel(still)
  }, [still, shown, served])
  const [hovered, setHovered] = useState(false)
  const hover = useHover(setHovered)
  // The 运行于 chooser, open while a run of a model not yet told where it runs asks first.
  const choosing = useState(false)
  // The 缺 N 项 menu, open while a run of a recipe that lacks a file or plugin shows what gets it instead. The card's run
  // button is the selection's only one while it is selected alone and drawn in full; only then does the run key open the
  // menu here.
  const needing = useNeeding(store, [id], solo && tier === 'full')
  const { provenance: made, note: first } = p?.results[p.current]?.made ?? {}
  // Of its edits the last that says something, as what is wrong there shows through those after it.
  const note = (p && stepChain(p).findLast(({ step, used }) => step.on && used?.made.note)?.used?.made.note) ?? first
  // What it lacks shows whether or not the menu is open: in its control row while that shows, else by its title.
  const lacked = useLacks(store, p?.recipe ?? null, made)?.needs.length ?? 0
  // That its model cannot make its recipe as it stands shows the same way, as a grid's cell the model cannot make.
  const backend = useStore(store, (s) => s.backend)
  const plugins = useStore(store, (s) => s.plugins)
  const envs = useStore(store, (s) => s.envs)
  const principal = useStore(store, (s) => s.principal)
  const unfit = useMemo(() => (p?.recipe ? (unsupported(backend, p.recipe)?.reason ?? null) : null), [backend, p])
  // And that its server's owner holds its workflow back, 待批准 or 无权限, which no other card's state says, or that the
  // engine its workflow was made for is not there to run it, which says what the workflow lacks by naming that engine.
  const held = useMemo(() => {
    const blocked = p?.recipe ? placeStop({ backend, plugins, envs, principal }, p.recipe) : null
    return blocked && (blocked.fix === 'wait' || blocked.fix === 'swap' || blocked.engine) ? blocked : null
  }, [backend, plugins, envs, principal, p])
  const lacks = held?.engine ? 0 : lacked
  // A text that feeds its prompt shows by its own, before or after it, or in its place.
  const wiredInputs = useMemo(() => readInputs(wired), [wired])
  const from = wiredInputs.get(PROMPT)?.[0]
  const fromText = useStore(store, (s) => (from ? s.doc.edges[from]?.from.node : undefined))
  const mediaEdges = useMemo(
    () => [...wiredInputs.entries()].flatMap(([role, edges]) => (role === PROMPT ? [] : edges.map((edge) => ({ edge, role })))),
    [wiredInputs],
  )
  // Read only the source pictures feeding this card so unrelated edits elsewhere on the canvas never redraw it.
  const linkedKey = useStore(store, (s) => {
    if (!mediaEdges.length) return ''
    return mediaEdges
      .map(({ edge, role }) => {
        const sourceId = s.doc.edges[edge]?.from.node
        const source = sourceId ? readImage(s.doc.nodes[sourceId]) : null
        const media = source && shownResult(source)
        const thumbAsset = media ? (stillOf(media) ?? '') : ''
        return `${edge}\0${role}\0${sourceId ?? ''}\0${source?.name ?? '?'}\0${thumbAsset}\0${media ? '1' : '0'}`
      })
      .join('\n')
  })
  const linkedInputs: LinkedInput[] = useMemo(() => {
    if (!linkedKey) return []
    return linkedKey.split('\n').map((line) => {
      const [edge, role, sourceId, name, thumbAsset, hasShown] = line.split('\0') as [string, Role, string, string, string, string]
      return {
        key: edge,
        role,
        from: sourceId,
        name,
        still: thumbAsset || undefined,
        empty: hasShown !== '1',
        ...(mayEdit ? { remove: () => void act.disconnect(store, edge) } : {}),
      }
    })
  }, [linkedKey, mayEdit, store])
  const cast = useCast(store, id)
  const [justMade, seen] = useJustMade(p, run, selected)
  // The start it waits on, carried over from the new picture a press away made it from (`awaitingStart`).
  const awaited = useStore(store, (s) => s.awaitingStart?.picture === id)
  const stopped = useStopped(store, id)
  if (!p) return null
  const busy = run?.state === 'running' || run?.state === 'queued'
  // Worded, in the run button's place in the control row, never at the prompt line's end: what the line ends with when
  // idle would take its place under the pointer as the run ends.
  const stop = busy && mayRun ? <BusyRun store={store} id={id} run={run} actions={actions} /> : undefined
  const liked = !!p.results[p.current]?.liked
  const video = (p.recipe?.output ?? result?.kind) === 'video'
  const className =
    `node card2d${selected ? ' selected' : ''}${seenBy ? ' seen' : ''}${liked ? ' is-liked' : ''}${dimmed ? ' dimmed' : ''}${away ? ' away' : ''}` +
    `${runClass(run)}${!clip && seeThrough(p, result?.asset) ? ' see-through' : ''}${drop ? ' dropping' : ''}${dragTakes ? ' taking' : ''}`
  const dropHue = drop && !drop.choose && !drop.blockers[drop.zone] ? ({ '--hue': roleHue[drop.zone] } as CSSProperties) : undefined
  const ring = pulse && <PulseRing key={pulse.n} pulse={pulse} />
  const mark = <AgentMark store={store} place={id} />
  const media = { height: rect.h }

  if (tier === 'dot')
    return (
      <div className={className} data-node={id} data-tier={tier} style={placed(rect, tier, seenBy)}>
        <div className="card2d-box" style={media}>
          {ring}
          {mark}
        </div>
      </div>
    )
  if (tier === 'block')
    return (
      <div className={className} data-node={id} data-tier={tier} style={placed(rect, tier, seenBy)}>
        <div className="card2d-box" style={media}>
          <div className="card2d-media">{shown && <img src={shown} alt={p.name} draggable={false} />}</div>
          {liked && <span className="card2d-liked-dot" role="img" aria-label="喜欢" />}
          {ring}
          {mark}
        </div>
      </div>
    )

  const older = p.results.length - 1
  const recipe = tier === 'full' ? p.recipe : null
  // Several selected, no card grows; the one selected keeps its controls with the pointer gone, a hovered one only then.
  // The 缺 N 项 menu open keeps them shown, as 重试 opens it on a card that shows no run button too, until nothing lacks.
  const controls = !!recipe && (solo || choosing[0] || needing[0] || (hovered && !selected))
  // Where it shows no control row to hold its run's stop, as an imported picture has none and no card selected with
  // others grows one, the stop gets a row of its own while the card is the one selected or under the pointer, as a
  // control row would show: it holds nothing else, so nothing takes the stop's place under the pointer as the run ends.
  const lone = controls || !(solo || hovered) ? null : (stop ?? (stopped !== null ? <Stopped said={stopped} /> : null))
  // Its row says what it lacks where it shows: by the one selected's run button, or else by a chip in that button's
  // place, but for the one selected on a page that may not run, which keeps its greyed button.
  const lacksInRow = controls && (solo ? mayRun : lacks > 0)
  // 不支持 is said in the row only by the one selected's run button, when nothing before it in `recipeStop`'s order is.
  const unfitInRow = controls && solo && mayRun && !lacks && !runBlocker(backend, p.recipe?.model ?? '')
  // Held back is said by the one selected's run button, which comes first in `recipeStop`'s order.
  const heldInRow = controls && solo && mayRun
  const go = () => runOrFix(store, id, actions, { choose: () => choosing[1](true), lacking: () => needing[1](true) })
  const own =
    controls && solo && recipe ? (
      <fieldset disabled={!mayEdit}>
        <PromptField store={store} id={id} recipe={recipe} line {...(mayRun ? { run: go } : {})} />
      </fieldset>
    ) : (
      <Prompt p={p} words={words.trim()} fed={!!fromText} />
    )
  // The selection shows one 重试: the card's run button says it for a failed generation where it shows, but not for the
  // others that stopped with it. A failure of the edit steps is retried by running the steps alone, never by making the
  // picture again, which the run button does; an imported picture has no recipe to make it again from, and a task on
  // Google Colab was not of the recipe.
  const ran = solo && mayRun && !!recipe
  const retry =
    run?.state !== 'failed' || !mayRun || onColab(run)
      ? undefined
      : run.kind === 'steps'
        ? (shown?: ShownPlaces) => void act.retrySteps(store, run, shown)
        : p.recipe && (!ran || run.retry?.all)
          ? run.retry
            ? () => void act.retryPicture(store, run)
            : go
          : undefined
  const panel = <PanelButton store={store} id={id} solo={solo} select={actions.select} />
  // A run the app was closed on did not fail: its badge says so, and the run button makes the picture again.
  const failed = tier === 'full' && run?.state === 'failed' && !run.interrupted ? run : undefined
  // A run of several's results two by two in its picture's place, which show them all, as the strip and the count would.
  const overview = justMade.length > 1 && (tier === 'full' || tier === 'compact')
  const strip = controls && solo && older > 0 && !overview && stripFits(rect.h, !!clip, !!failed)
  const over = strip || !!failed
  // Status always shows: the count gives way only to the strip, whose 全部 says it; a failure's band carries it.
  const count = older > 0 && !strip && !overview && <span className="card2d-count">{p.results.length}</span>
  return (
    <div className={className} data-node={id} data-tier={tier} style={placed(rect, tier, seenBy)}>
      <TitleRow icon={video ? <Film /> : <Picture />} name={p.name} rename={{ store, id }} renaming={renaming} titled={titled}>
        <SeenTag by={seenBy} />
        <Badges
          store={store}
          id={id}
          p={p}
          stale={busy ? null : staleWhy(freshness)}
          busy={busy}
          liked={liked}
          lacks={lacksInRow ? 0 : lacks}
          unfit={unfitInRow ? null : unfit}
          held={heldInRow ? null : held}
          compact={tier === 'compact'}
        />
      </TitleRow>
      <div className={`card2d-stack${dropHue ? ' drop' : ''}`} style={dropHue} {...hover}>
        {older > 0 && <span className="card2d-peek far" />}
        {older > 0 && <span className="card2d-peek" />}
        <div className="card2d-box">
          {mark}
          <div className="card2d-media" style={media}>
            {overview ? (
              <JustMade
                id={id}
                p={p}
                made={justMade}
                mayEdit={mayEdit}
                src={src}
                done={() => {
                  seen()
                  if (!selected) actions.select(id)
                }}
              />
            ) : clip ? (
              <Clip
                key={clip.asset}
                result={clip}
                name={p.name}
                small={tier !== 'full'}
                playing={(hovered || selected) && !busy}
                hidden={false}
                src={src}
              />
            ) : shown ? (
              <img src={shown} alt={p.name} draggable={false} />
            ) : (
              // A run's state takes the empty picture's place, and the prompt field below asks for a description; so does
              // the start it waits on, as it did on the new picture's card.
              !busy && (awaited ? <StartProgress store={store} /> : <span className="card2d-empty">{video ? <Film /> : <Picture />}</span>)
            )}
            <RunOverlay store={store} id={id} run={run} badge={!titled ? null : tier === 'full' ? 'words' : 'dot'} />
            {!failed && count}
            {hovered && mayEdit && tier === 'full' && result && !overview && <LikeButton store={store} id={id} liked={liked} />}
            {/* Over the media's foot, not under it: placing and tidying keep room below a card for its control row
                alone (CONTROL_ROW), so the card grows by nothing else. No taller than the media, which would cut it
                off from the top: a strip that does not fit gives way. The reason is cut to a line, so its tip has the
                whole of it. */}
            {over && (
              <div className="card2d-over" style={OVER_STYLE}>
                {strip && <ResultsStrip store={store} id={id} p={p} mayEdit={mayEdit} review={() => actions.review(id)} w={rect.w} />}
                {failed && (
                  <div data-tip={failed.message}>
                    <Failed
                      store={store}
                      id={id}
                      run={failed}
                      mayRun={mayRun}
                      mayEdit={mayEdit}
                      actions={actions}
                      retry={retry}
                      inspected={solo}
                    >
                      {count}
                    </Failed>
                  </div>
                )}
              </div>
            )}
          </div>
          {tier === 'full' && (
            <div className="card2d-body">
              {/* What the result did not follow, one line whatever its length: it takes 24 px of the room below the card,
                  which the control row leaves it while it does not show, and the gap to the next card while it does. */}
              {note && (
                <p className="quiet card2d-note" data-tip={note}>
                  {note}
                </p>
              )}
              {recipe && (
                <CardInputs
                  store={store}
                  model={recipe.model}
                  takesNegative={takes(backend, recipe).negative}
                  output={recipe.output}
                  linked={linkedInputs}
                  cast={cast}
                  takeOff={(entityId) => void act.takeSettingOff(id, entityId)}
                  update={(entityId) => updateOnCard(store, id, entityId)}
                  hasPromptLink={!!fromText}
                  expanded={solo}
                  mayEdit={mayEdit}
                  onFixModel={() => chooseModel(store, id)}
                />
              )}
              <div className="card2d-line">
                {from && fromText && recipe ? (
                  <PromptWith
                    store={store}
                    target={solo ? id : undefined}
                    onMode={mayEdit ? (mode) => act.joinText(store, id, mode) : undefined}
                    from={fromText}
                    mode={storedTextMode(node)}
                    prompt={words}
                    settings={cast}
                    own={own}
                    invalid={!prompted(backend, p) ? '当前工作流不接收提示词' : undefined}
                    {...(mayEdit ? { unlink: () => void act.disconnect(store, from) } : {})}
                  />
                ) : !prompted(backend, p) ? (
                  // The line keeps its room, which the card's size counts (CARD_CHROME).
                  <span />
                ) : (
                  <>
                    {own}
                    {solo && mayEdit && recipe && (
                      <button
                        type="button"
                        className="card2d-snippet-add"
                        data-port-in={PROMPT}
                        aria-label="引入提示词片段"
                        data-tip="引入提示词片段"
                      >
                        <TextGlyph />
                      </button>
                    )}
                  </>
                )}
              </div>
              {controls && recipe && (
                <div className="card2d-controls">
                  {solo && mayRun ? (
                    <SoloControls
                      store={store}
                      id={id}
                      recipe={recipe}
                      w={rect.w}
                      made={made}
                      run={run}
                      freshness={freshness}
                      also={also}
                      go={go}
                      choosing={choosing}
                      needing={needing}
                      select={actions.select}
                      locked={!mayEdit}
                      stop={stop}
                    />
                  ) : (
                    <ControlRow
                      store={store}
                      edit={act.pictureEdit(store, id)}
                      recipe={recipe}
                      node={id}
                      w={rect.w}
                      choosing={choosing}
                      settings={panel}
                      locked={!mayEdit}
                      stop={stop ?? (stopped && <Stopped said={stopped} />)}
                      run={
                        lacks && !solo ? (
                          <LacksMenu store={store} id={id} recipe={recipe} made={made} shown={needing} />
                        ) : (
                          // The one selected on a page that may not run keeps its run button where it is, greyed, so
                          // the page says why rather than seeming to lack one.
                          solo && (
                            <span className="card2d-go blocked">
                              <Unavailable look="card2d-run" reason="viewer" label="生成">
                                <Generate />
                                <span className="card2d-value">生成</span>
                              </Unavailable>
                            </span>
                          )
                        )
                      }
                    />
                  )}
                </div>
              )}
              {lone && (
                <div className="card2d-controls">
                  <div className="card2d-row">{lone}</div>
                </div>
              )}
            </div>
          )}
          {p.recipe && (
            <InputPorts
              store={store}
              model={p.recipe.model}
              output={p.recipe.output}
              h={rect.h}
              wired={wired}
              takes={dragTakes}
              drop={drop}
            />
          )}
          <span
            className={`card2d-out${feeds ? ' fed' : ''}`}
            style={{ top: rect.h / 2 }}
            data-port={id}
            data-tip={video ? '拖出连线或新建视频' : '拖出连线或新建图片'}
          >
            {video ? <Film /> : <Picture />}
          </span>
          {ring}
        </div>
      </div>
    </div>
  )
}

/**
 * What the title row says about picture `id` besides its name, each as its own badge: `stale` says why it is stale,
 * `lacks` how many files and plugins it lacks to run here, `unfit` why its model cannot make its recipe as it stands
 * (`unsupported`), and `held` that its server's owner has not approved its workflow, or declined it. While it runs (`busy`), neither its recipe nor its steps are said to be behind: the run is making them
 * again. At `compact`, where the title row is drawn twice as large, the name keeps its room: a warning is a dot and the edit
 * steps lose their count, each saying it in its tip.
 */
function Badges({
  store,
  id,
  p,
  stale,
  busy,
  liked,
  lacks,
  unfit,
  held,
  compact,
}: {
  store: Store
  id: string
  p: ImageParams
  stale: string | null
  busy: boolean
  liked: boolean
  lacks: number
  unfit: string | null
  held: PlaceBlocker | null
  compact: boolean
}) {
  const cost = p.results[p.current]?.made?.cost
  // `tip` is the state and why, 「状态：原因」, which a dot says; beside the word drawn, `beside` may leave the word out.
  const warn = (word: string, tip: string, beside = tip) =>
    compact ? (
      <span className="card2d-tag warn dot" role="img" aria-label={word} data-tip={tip} />
    ) : (
      <span className="card2d-tag warn" data-tip={beside}>
        {word}
      </span>
    )
  return (
    <>
      {cost && <span className="card2d-tag">{money(cost)}</span>}
      {!p.recipe && <span className="card2d-tag">导入</span>}
      <StepsTag store={store} id={id} p={p} busy={busy} compact={compact} />
      {lacks > 0 && warn(`缺 ${lacks} 项`, `缺 ${lacks} 项：缺少的模型和插件`, '缺少的模型和插件')}
      {unfit && warn(BLOCKED.unsupported, unfit)}
      {held && warn(held.label, held.reason)}
      {stale && warn('已改动', `已改动：${stale}`, stale)}
      {liked && (
        <span className="card2d-liked" role="img" aria-label="喜欢">
          <Heart filled />
        </span>
      )}
    </>
  )
}

/**
 * The ✎ badge of picture `id`'s edit steps, how many it has; while any of them is out of date and it is not `busy`
 * making them again, a warning that what the picture shows is behind them, as 已改动 says of its recipe.
 */
function StepsTag({ store, id, p, busy, compact }: { store: Store; id: string; p: ImageParams; busy: boolean; compact: boolean }) {
  const count = stepsOf(p).length
  const stale = staleSteps(stepChain(p))
  if (stale.length && !busy) return <StaleSteps store={store} id={id} p={p} stale={stale} compact={compact} />
  return count ? (
    <span className="card2d-tag" data-tip={`${count} 个编辑步骤`}>
      <Pencil />
      {!compact && count}
    </span>
  ) : null
}

/**
 * The ✎ badge of picture `id`'s edit steps, `stale` of them out of date: 待更新 and how many, or, when one of those cannot
 * run, what keeps the first such from running, in the words its edit steps say it in (`blockerWords`). Only a picture
 * with a step out of date has its steps checked.
 */
function StaleSteps({ store, id, p, stale, compact }: { store: Store; id: string; p: ImageParams; stale: Link[]; compact: boolean }) {
  const { checks } = useStepChecks(store, id, p, useEditSteps(store))
  const blocked = stale.map((l) => blockerWords(checks.get(l.step.id))).find((b) => b !== undefined)
  return (
    <span className="card2d-tag warn" data-tip={blocked?.tip ?? `待更新：${stale.length} 个编辑步骤`}>
      <Pencil />
      {!compact && (blocked?.word ?? stale.length)}
    </span>
  )
}

/**
 * Whether the card of picture `p` accepts a prompt: driven by `modelInputs`, matching what the model and workflow
 * actually take.
 */
const prompted = (backend: Offering, p: ImageParams): boolean => !p.recipe || modelInputs(backend, p.recipe.model, p.recipe.output).prompt

/**
 * The prompt `words`, one line; an imported picture, which has none, says its size instead. One a text feeds says
 * nothing of a blank prompt, the text's words beside it being what it is made from.
 */
function Prompt({ p, words, fed }: { p: ImageParams; words: string; fed: boolean }) {
  const result = p.results[p.current]
  if (p.recipe) return words || !fed ? <span className={`card2d-prompt${words ? '' : ' none'}`}>{words || '无提示词'}</span> : null
  return result && <span className="card2d-tag">{`${result.width} × ${result.height}`}</span>
}

export const PictureCard = memo(PictureCardView, sameProps)

/**
 * The card of a new picture not made yet, where it will be: its picture empty, its description to write, focused, for a
 * model that takes one, and the control row and run button of the card it becomes, the settings the inspector would hold
 * in ⚙'s menu. 生成 or Enter makes it, 关闭 closes it, keeping what was typed for the next new picture, and Esc leaves it
 * as a press away from it does, which keeps it as a picture not run. It is the page's own until made, so a picture
 * nobody went on to write never reaches the project, its undo or the others on it. While nothing can run, its 生成 offers
 * the ways to start; a start asked for there shows in place of its empty picture, and the card runs once something can.
 * Kept as a picture not run, that picture waits on the start in its place; 关闭 drops it. While the kernel is asked for
 * it (`making`), the card stays as it was written, says so once that takes a while, and takes no press or key; not made,
 * it is written on again, with why on it (`notMade`).
 */
export function DraftCard({
  store,
  draft,
  rect,
  takes: dragTakes = null,
  drop = null,
  making = false,
  notMade,
  change,
  create,
  cancel,
  leave,
  runKey,
}: {
  store: Store
  draft: Draft
  /** Where its picture will be, in the world. */
  rect: Rect
  /** While a wire is drawn on the canvas: the ports it may land on here, space-separated; null otherwise. */
  takes?: string | null | undefined
  /** A wire or file dragged onto the draft card. */
  drop?: DropZones | null | undefined
  making?: boolean
  notMade?: NotMade | undefined
  change(update: (draft: Draft) => Draft): void
  /** Makes it, with `start` running it with its own model and each of `others`. */
  create(start: boolean, others: ModelPick[], cost?: SaidCost): void
  cancel(): void
  leave(): void
  /** Takes what its 生成 button does while it shows, so Ctrl+Enter does it too with the keys elsewhere. */
  runKey?: RefObject<(() => void) | null> | undefined
}) {
  const backend = useStore(store, (s) => s.backend)
  const envs = useStore(store, (s) => s.envs)
  const doc = useStore(store, (s) => s.doc)
  const library = useStore(store, (s) => s.models.models)
  const { recipe } = draft
  // A text the draft was drawn from joins its words to the draft's own, as on the picture it becomes.
  const fromText = draft.inputs.find((i) => i.role === PROMPT)?.from
  const pictures = draft.inputs.flatMap(({ from, role }) => (role === PROMPT ? [] : [{ from, role }]))
  const roles = pictures.map((i) => i.role)
  const edit: act.RecipeEdit = {
    set: (patch) => change((d) => act.patchDraft(store, d, patch)),
    roles: () => roles,
    inputs: () => draft.inputs.map((i) => i.role),
  }
  const others = othersOf(draft.also, recipe, backend, roles)
  const outputs = outputsOf(backend, recipe)
  const of = act.draftOf(doc, draft)
  const { blocked, issue, starts, choosing, menu, go, cost, ready } = useNewPicture({
    store,
    recipe,
    others,
    inputs: draft.inputs,
    of,
    change: (update) => change((d) => act.patchDraft(store, d, update(d.recipe))),
    create: (cost) => create(true, others, cost),
    runKey,
  })
  const cast = act.newCast({ doc, backend }, of, draft.inputs, recipe)
  const spec = modelInputs(backend, recipe.model, recipe.output)
  const takesPrompt = spec.prompt
  const linkedInputs: LinkedInput[] = pictures.map((input, index) => {
    const source = readImage(doc.nodes[input.from])
    const shown = source && shownResult(source)
    return {
      key: `draft-${input.from}-${input.role}-${index}`,
      role: input.role,
      from: input.from,
      name: source?.name ?? '?',
      still: shown ? stillOf(shown) : undefined,
      empty: !shown,
      remove: () => change((d) => ({ ...d, inputs: d.inputs.filter((x) => !(x.from === input.from && x.role === input.role)) })),
    }
  })
  // The start is the new picture's still being written, not of one the kernel is asked for.
  const awaited = useStore(store, (s) => !making && s.awaitingStart !== null && s.awaitingStart.picture === undefined)
  // As a lost connection comes back, not before it is: the start would be spent on a run that is refused.
  const online = useStore(store, (s) => s.online)
  // The start the person asked for is ready once something can run and the draft has its model: it runs, once, as they
  // asked, through the spend gate as any run. A model they picked meanwhile that still cannot run is left to its badge,
  // with nothing opened by itself. The store is read as it is, so the run is not asked twice.
  useEffect(() => {
    const asked = store.state.awaitingStart
    if (making || !asked || asked.picture !== undefined || !ready || !online) return
    store.set({ awaitingStart: null })
    if (!blocked) create(true, others)
  })
  const video = recipe.output === 'video'
  const model = backend.models.find((m) => m.id === recipe.model)
  // It has the keys as it opens; not made, it takes them back unless another field has them by then.
  const [takesKeys, setTakesKeys] = useState(!making)
  useEffect(() => setTakesKeys(!making && !isTyping(document.activeElement)), [making])
  const setPrompt = (prompt: string) => edit.set({ prompt })
  const words = act.draftPrompt(doc, draft)
  const field = (
    <Text
      className="card2d-field"
      value={words}
      placeholder="描述你想要的画面，回车生成"
      focus={takesKeys}
      onCommit={setPrompt}
      onDraft={fromText ? setPrompt : undefined}
      onSubmit={go}
      onEscape={leave}
    />
  )
  const comparing = others.length > 0 ? `对比 ${others.length}` : undefined
  // A run refused for a model picked in 对比 flashes ⚙, which holds 对比, and its menu marks the model.
  const refused = useRefusedPick(store, DRAFT, others)
  // Only the settings its model takes, as the inspector shows them: a workflow keeps the rest as it has them.
  const taken = takes(backend, recipe)
  // A draft has no inspector, so what its row leaves out (`left`) is set in this menu.
  const settings = (left: LeftOut) => (
    <Chip
      label={
        <>
          <Settings />
          {comparing && <span className="card2d-value">{comparing}</span>}
        </>
      }
      name={others.length ? undefined : '更多设置'}
      title="更多设置"
      warn={!!refused}
      pulse={refused?.n}
    >
      {(close) => (
        <>
          {outputs.length > 1 && (
            <MenuGroup name="类型">
              <OutputItems outputs={outputs} recipe={recipe} set={(patch) => edit.set(fitChange(recipe, patch, backend))} close={close} />
            </MenuGroup>
          )}
          {left.tier && (
            <MenuGroup name="质量">
              <TierItems model={model} recipe={recipe} set={edit.set} close={close} />
            </MenuGroup>
          )}
          {video && left.shape && (
            <MenuGroup name="时长">
              <DurationItems model={model} recipe={recipe} set={edit.set} close={close} />
            </MenuGroup>
          )}
          {/* On the card a video's length takes its shape's place, as a narrow row leaves it out, so it is set here. */}
          {(video ? taken.size : left.shape) && (
            <MenuGroup name="比例">
              <SizeItems model={model} recipe={recipe} set={edit.set} close={close} />
            </MenuGroup>
          )}
          {video && taken.duration && (
            <MenuGroup name="帧率">
              <FpsItems model={model} recipe={recipe} set={edit.set} close={close} />
            </MenuGroup>
          )}
          {taken.negative && (
            <MenuGroup name="反向提示词">
              <div className="menu-field">
                <Text
                  className="card2d-field"
                  value={recipe.negative}
                  placeholder="例如：文字、水印"
                  onCommit={(negative) => edit.set({ negative })}
                />
              </div>
            </MenuGroup>
          )}
          {taken.seed && (
            <MenuGroup name="种子">
              <SeedItems recipe={recipe} set={edit.set} lastSeed={undefined} />
            </MenuGroup>
          )}
          {pictures.length > 0 && (
            <MenuGroup name="输入">
              {pictures.map((input) => {
                const source = readImage(doc.nodes[input.from])
                const r = source && currentResult(source)
                const still = r && stillOf(r)
                const name = source?.name ?? '?'
                return (
                  <div key={input.from} className="input-row menu-field">
                    {still ? <img src={thumbUrl(still)} alt="" /> : <span className="thumb-empty" />}
                    <span className="input-name" data-tip={name} aria-description={name}>
                      {name}
                    </span>
                    <span className="role-tag" style={{ '--hue': roleHue[input.role] } as CSSProperties}>
                      <span className="role-dot" />
                      {inputSlot(backend, recipe.model, spec, input.role)?.name ?? portName[input.role]}
                    </span>
                    <CancelButton
                      small
                      label={`断开「${name}」`}
                      onClick={() => change((d) => ({ ...d, inputs: d.inputs.filter((x) => x.from !== input.from) }))}
                    />
                  </div>
                )
              })}
            </MenuGroup>
          )}
          <MenuGroup name="对比">
            <CompareMenu
              backend={backend}
              envs={envs}
              recipe={recipe}
              roles={draft.inputs.map((input) => input.role)}
              also={others}
              refused={refused}
              toggle={(pick) =>
                change((d) => ({
                  ...d,
                  also: others.some((o) => o.model === pick.model && o.tier === pick.tier)
                    ? others.filter((o) => o.model !== pick.model || o.tier !== pick.tier)
                    : [...others, pick],
                }))
              }
            />
          </MenuGroup>
          <DraftSubmitPreview
            prompt={
              takesPrompt
                ? fromText
                  ? composePrompt(words, readText(doc.nodes[fromText])?.text ?? '', act.draftTextMode(draft))
                  : words
                : null
            }
            negative={taken.negative && recipe.negative.trim() ? recipe.negative.trim() : null}
            modelName={modelTitle(backend, library, recipe)}
            place={
              placeOf(backend, recipe.model) === undefined ? '未选择运行位置' : placeName(backend, placeOf(backend, recipe.model)!).name
            }
            inputs={pictures.map((input) => ({
              key: `${input.from}-${input.role}`,
              role: input.role,
              label: inputSlot(backend, recipe.model, spec, input.role)?.name ?? portName[input.role],
              name: readImage(doc.nodes[input.from])?.name ?? '?',
            }))}
            params={[
              { label: '数量', value: `${recipe.count} ${video ? '段' : '张'}`, mono: true },
              ...(taken.size ? [{ label: '尺寸', value: `${recipe.width} × ${recipe.height}`, mono: true }] : []),
              ...(video && taken.duration
                ? [
                    { label: '时长', value: `${recipe.duration} 秒`, mono: true },
                    { label: '帧率', value: `${recipe.fps} fps`, mono: true },
                  ]
                : []),
              ...(model && model.tiers.length > 1 ? [{ label: '质量', value: tierName(recipe.tier, model) }] : []),
              ...(spec.strength && pictures.some((i) => i.role === 'init')
                ? [{ label: '重绘幅度', value: recipe.strength.toFixed(2), mono: true }]
                : []),
              ...(taken.seed
                ? [{ label: '种子', value: recipe.seed === null || recipe.seed < 0 ? '随机' : String(recipe.seed), mono: true }]
                : []),
            ]}
          />
        </>
      )}
    </Chip>
  )
  return (
    <div
      className={`card2d selected ${making ? 'making-card' : 'draft-card'}`}
      data-node={making ? undefined : DRAFT}
      data-tier="full"
      style={placed(rect, 'full')}
    >
      <TitleRow icon={video ? <Film /> : <Picture />} name={video ? '新建视频' : '新建图片'}>
        {!making && (
          <button className="card2d-icon card2d-drop" aria-label="关闭" data-tip="关闭" onClick={cancel}>
            <Close />
          </button>
        )}
      </TitleRow>
      <div className="card2d-stack">
        <div className="card2d-box" inert={making}>
          <div className="card2d-media" style={{ height: rect.h }}>
            {awaited && starts ? <StartProgress store={store} /> : <span className="card2d-empty">{video ? <Film /> : <Picture />}</span>}
            {notMade && <NotMadeBand notMade={notMade} />}
          </div>
          <div className="card2d-body">
            <CardInputs
              store={store}
              model={recipe.model}
              takesNegative={takes(backend, recipe).negative}
              output={recipe.output}
              linked={linkedInputs}
              cast={cast}
              takeOff={(entityId) => change((d) => ({ ...d, ...withoutSetting(act.draftOf(store.state.doc, d), entityId) }))}
              hasPromptLink={!!fromText}
              expanded
              mayEdit
            />
            <div className="card2d-line">
              {fromText ? (
                <PromptWith
                  store={store}
                  target={DRAFT}
                  onMode={(textMode) => change((d) => ({ ...d, textMode }))}
                  from={fromText}
                  mode={act.draftTextMode(draft)}
                  prompt={words}
                  settings={cast}
                  own={field}
                  invalid={!takesPrompt ? '当前工作流不接收提示词' : undefined}
                  unlink={() => change(({ textMode: _kept, ...d }) => ({ ...d, inputs: d.inputs.filter((i) => i.role !== PROMPT) }))}
                />
              ) : (
                takesPrompt && (
                  <>
                    {field}
                    <button
                      type="button"
                      className="card2d-snippet-add"
                      data-port-in={PROMPT}
                      aria-label="引入提示词片段"
                      data-tip="引入提示词片段"
                    >
                      <TextGlyph />
                    </button>
                  </>
                )
              )}
            </div>
            {takesPrompt && ownWordsShown(store, draft) && (
              <Triggers
                words={recipeTriggers(offersFor(backend, recipe.model).loras, library, recipe.loras)}
                prompt={words}
                setPrompt={setPrompt}
              />
            )}
            <div className="card2d-controls">
              <ControlRow
                store={store}
                edit={edit}
                recipe={recipe}
                w={rect.w}
                run={
                  <DraftGo
                    store={store}
                    recipe={recipe}
                    cost={cost}
                    blocked={blocked}
                    issue={issue}
                    go={go}
                    menu={menu}
                    put={(model) => edit.set(fitChange(recipe, { model }, backend))}
                  />
                }
                runText={draftText(newEstimate(store, recipe, cost), blocked, issue)}
                choosing={choosing}
                settings={settings}
                settingsText={comparing}
              />
            </div>
          </div>
          {/* Its ports end the lines drawn into the draft, which are named after the picture they come from. */}
          <InputPorts
            store={store}
            model={recipe.model}
            output={recipe.output}
            h={rect.h}
            wired={draft.inputs.map((i) => `${i.role}:draft-${i.from}`).join(' ')}
            takes={dragTakes}
            drop={drop}
          />
        </div>
        {making && <MakingBadge />}
      </div>
    </div>
  )
}

/**
 * Why the kernel did not make a card, or bring it in, and the one thing that may help: over the foot of its media, or
 * `under` the box of a card of words, which it would cover.
 */
function NotMadeBand({ notMade, under = false }: { notMade: NotMade; under?: boolean }) {
  const go = notMade.disconnect ?? notMade.retry
  return (
    <div className={under ? 'card2d-under' : 'card2d-over'} style={OVER_STYLE}>
      <div className="card2d-error" role="alert">
        <Alert />
        <span className="card2d-reason" data-tip={notMade.message}>
          {notMade.message}
        </span>
        {/* Pressed while the words are typed on, it leaves them their field until it sends them with the rest. */}
        {go && (
          <button className="chip card2d-retry" onMouseDown={(e) => e.preventDefault()} onClick={go}>
            {notMade.disconnect ? '断开' : '重试'}
          </button>
        )}
        <Said text={notMade.detail} />
      </div>
    </div>
  )
}

/** `NotMadeBand` where the card is too small on screen for its words. */
const NotMadeDot = ({ notMade: { message } }: { notMade: NotMade }) => (
  <span className="card2d-state dot failed" role="img" aria-label={message} data-tip={message} />
)

/**
 * The card of a file being brought in, from the drop until its picture stands there (`Arriving`): the picture as the page
 * itself can show it, in its own shape once that is known. It says so once that takes a while; not brought in, it says why
 * and can be asked for again or closed.
 */
export function ArrivingCard({
  store,
  arriving: { key, name, rect, src, shape, notMade },
  tier,
  titled,
}: {
  store: Store
  arriving: act.Arriving
  tier: Tier
  titled: boolean
}) {
  const full = tier === 'full'
  return (
    <div className="card2d making-card" data-arriving={key} data-tier={tier} style={placed(rect, tier)}>
      <TitleRow icon={<Picture />} name={name} titled={titled}>
        {notMade && (
          <button className="card2d-icon card2d-drop" aria-label="关闭" data-tip="关闭" onClick={() => act.giveUp(store, key)}>
            <Close />
          </button>
        )}
      </TitleRow>
      <div className="card2d-stack">
        <div className="card2d-box">
          <div className="card2d-media" style={{ height: rect.h }}>
            {src ? (
              <img src={src} alt="" draggable={false} />
            ) : (
              <span className="card2d-empty">
                <Picture />
              </span>
            )}
            {notMade && full && <NotMadeBand notMade={notMade} />}
          </div>
          {full && (
            <div className="card2d-body">
              <div className="card2d-line">{shape && <span className="card2d-tag">{`${shape.width} × ${shape.height}`}</span>}</div>
            </div>
          )}
        </div>
        {!notMade && <MakingBadge words="正在导入" dot={!full} />}
        {notMade && !full && <NotMadeDot notMade={notMade} />}
      </div>
    </div>
  )
}

/** How long, in ms, the kernel may take to make a new card before the one that stands there says that it does. */
const AT_ONCE_MS = 300

/** Whether the kernel has taken longer than that for a new card that `waits` for it. */
function useLate(waits: boolean): boolean {
  const [late, setLate] = useState(false)
  useEffect(() => {
    if (!waits) return
    const timer = setTimeout(() => setLate(true), AT_ONCE_MS)
    return () => {
      clearTimeout(timer)
      setLate(false)
    }
  }, [waits])
  return late
}

/**
 * What a card says on its media while the kernel is asked for it, unless the answer comes at once: `words`, or at
 * `compact` a `dot` with them in its tip.
 */
function MakingBadge({ words = '正在新建', dot = false }: { words?: string; dot?: boolean }) {
  const late = useLate(true)
  const look = 'card2d-state running making'
  return (
    <div role="status">
      {late &&
        (dot ? <span className={`${look} dot`} role="img" aria-label={words} data-tip={words} /> : <span className={look}>{words}</span>)}
    </div>
  )
}

/** A titled group of a menu's items. */
function MenuGroup({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div className="menu-group">
      <div className="menu-head">{name}</div>
      {children}
    </div>
  )
}

/**
 * Collapsible preview of what a draft would submit, kept inside the draft's 更多设置 menu so the card face stays clean
 * and un-sent drafts never claim anything was already sent.
 */
function DraftSubmitPreview({
  prompt,
  negative,
  modelName,
  place,
  inputs,
  params,
}: {
  prompt: string | null
  negative: string | null
  modelName: string
  place: string
  inputs: readonly { key: string; role: Role; label: string; name: string }[]
  params: readonly { label: string; value: string; mono?: boolean }[]
}) {
  const [open, setOpen] = useState(false)
  const groupRef = useRef<HTMLDivElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (!open) return
    const reveal = () => {
      const body = bodyRef.current
      if (!body) return
      const menu = body.closest?.('.menu') as HTMLElement | null | undefined
      if (!menu || !menu.clientHeight) {
        body.scrollIntoView?.({ block: 'nearest' })
        return
      }
      const menuRect = menu.getBoundingClientRect()
      const bodyRect = body.getBoundingClientRect()
      const groupRect = groupRef.current?.getBoundingClientRect() ?? bodyRect
      if (bodyRect.bottom > menuRect.bottom) {
        const needed = bodyRect.bottom - menuRect.bottom + 8
        const maxUp = Math.max(0, groupRect.top - menuRect.top)
        menu.scrollTop += Math.min(needed, maxUp)
      }
    }
    reveal()
    // Re-check after Popover's own rAF placement pass in case menu maxHeight adjusted on expansion.
    const frame = requestAnimationFrame(reveal)
    return () => cancelAnimationFrame(frame)
  }, [open])
  return (
    <div ref={groupRef} className="menu-group draft-submit-preview">
      <button type="button" className="draft-submit-toggle" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <span>提交内容</span>
        <ChevronDown />
      </button>
      {open && (
        <div ref={bodyRef} className="draft-submit-body" role="region" aria-label="提交内容">
          <Stat label="提示词">
            <span className="draft-submit-prompt">{prompt === null ? '当前工作流不接收提示词' : prompt.trim() || '无'}</span>
          </Stat>
          {negative && (
            <Stat label="反向提示词">
              <span className="draft-submit-prompt">{negative}</span>
            </Stat>
          )}
          <div className="draft-submit-grid">
            <Stat label="模型">{modelName}</Stat>
            <Stat label="运行位置">{place}</Stat>
          </div>
          <Stat label="输入图片">
            {inputs.length ? (
              <span className="draft-submit-inputs">
                {inputs.map((item) => (
                  <span key={item.key} className="draft-submit-input" style={{ '--hue': roleHue[item.role] } as CSSProperties}>
                    <span className="role-dot" />
                    <span>{`${item.label}：${item.name}`}</span>
                  </span>
                ))}
              </span>
            ) : (
              '无'
            )}
          </Stat>
          <div className="draft-submit-grid">
            {params.map((item) => (
              <Stat key={item.label} label={item.label} {...(item.mono ? { mono: true } : {})}>
                {item.value}
              </Stat>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

/** How much larger a text's words are drawn at `compact`, as its title is (`--t` in canvas2d.css), so they still read. */
const COMPACT_WORDS = 2

/**
 * The card of a text: its words, to write in while it is selected, and the port its line leaves by for the 文本 port of
 * each picture that adds them to its prompt. `feeds` says some picture does. A note's card is the same but for the port:
 * its words feed nothing. One just added is written in before the kernel has made it (`Added`), and says under its box
 * when that takes a while or came to nothing.
 */
export const TextCard = memo(function TextCard({
  store,
  id,
  rect,
  tier,
  titled = true,
  selected,
  feeds,
  dimmed,
  away = false,
  pulse = null,
  seenBy,
}: {
  store: Store
  id: string
  rect: Rect
  tier: Tier
  /** Its title row says its name (`Drawn`). */
  titled?: boolean
  selected: boolean
  feeds: boolean
  /** A search is open that does not find it: it steps back, as a picture does. */
  dimmed: boolean
  /** It cannot feed the port picking what feeds it, so it steps back. */
  away?: boolean
  /** The flash that says "here", while it has one, as when a new picture waits on it for words. */
  pulse?: Pulse | null
  /** Someone else with the project open who has it selected. */
  seenBy?: Presence | undefined
}) {
  const added = useStore(store, (s) => s.added.find((a) => (a.id ?? a.key) === id))
  const kept = useStore(store, (s) => s.doc.nodes[id])
  const node = added?.node ?? kept
  const waiting = !!added && added.id === undefined
  const late = useLate(waiting)
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const renaming = useStore(store, (s) => s.renameNode === id)
  const text = useMemo(() => readWords(node), [node])
  const note = node?.type === NOTE
  const Glyph = note ? NoteGlyph : TextGlyph
  // Near enough to read its words, it is near enough to write them: a text added zoomed out takes what is typed next.
  const near = tier === 'full' || tier === 'compact'
  const chosen = selected || waiting
  // What is typed on it as someone else signs in is kept with it for the one who typed it (`keepStart`).
  const typed = useRef<string>(undefined)
  const words = text?.text
  useEffect(() => {
    if (!waiting) return
    return store.beforeHandover(() => {
      if (typed.current !== undefined) act.writeAdded(store, id, typed.current, words ?? '')
    })
  }, [waiting, store, id, words])
  const writable = near && chosen && mayEdit
  const writing = useStore(store, (s) => s.writeText === id)
  // Its field took the keys as it showed; selected again later, the text is only selected.
  useEffect(() => {
    if (writing && writable) store.set({ writeText: null })
  }, [writing, writable, store])
  // Written in, the card grows with its words before they are sent (`growing`); once the document has them, or the card
  // is gone, it is as tall as the document's words again. A send refused, as when the person may no longer edit, leaves
  // the words as they were, so the field's commit lets go of the height too once the page has caught up, whatever came of
  // it: a draft's height around the old words would stay until they next changed.
  useEffect(
    () => () => {
      if (store.state.growing?.id === id) store.set({ growing: null })
    },
    [words, store, id],
  )
  if (!text) return null
  const grow = (draft: string) => {
    typed.current = draft
    const { h } = textBox(draft)
    const now = store.state.growing
    if (now?.id !== id || now.h !== h) store.set({ growing: { id, h } })
  }
  const scale = tier === 'compact' ? COMPACT_WORDS : 1
  // The whole lines the card holds at the size its words are drawn: its words, written or read, are boxed to them, so a
  // card twice as tall as its lines at `compact` never shows part of one as its field scrolls.
  const lines = Math.max(1, Math.floor((rect.h - TEXT_WORDS.inset) / (TEXT_WORDS.line * scale)))
  const hint = note ? '写下备注' : '写下可复用的提示词'
  return (
    <div
      className={`${waiting ? 'making-card' : 'node'} card2d text${note ? ' note' : ''}${chosen ? ' selected' : ''}${seenBy ? ' seen' : ''}${dimmed ? ' dimmed' : ''}${away ? ' away' : ''}`}
      data-node={id}
      data-tier={tier}
      style={placed(rect, tier, seenBy)}
    >
      {near && (
        <TitleRow icon={<Glyph />} name={text.name} {...(!waiting && { rename: { store, id } })} renaming={renaming} titled={titled}>
          <SeenTag by={seenBy} />
          {added && (late || added.notMade) && (
            <button className="card2d-icon card2d-drop" aria-label="关闭" data-tip="关闭" onClick={() => act.dropAdded(store, added.key)}>
              <Close />
            </button>
          )}
        </TitleRow>
      )}
      <div className="card2d-box" style={{ height: rect.h }}>
        <AgentMark store={store} place={id} />
        {/* Too far to read its words, it shows what it is, as a picture shows its thumbnail. */}
        {tier === 'block' && (
          <span className="card2d-kind" role="img" aria-label={text.name}>
            <Glyph />
          </span>
        )}
        {near && (
          <div className="card2d-words" style={{ height: TEXT_WORDS.inset + lines * TEXT_WORDS.line * scale }}>
            {/* As a picture's prompt, a field only on the card selected; the others are plain text. */}
            {writable ? (
              <Text
                className="card2d-field"
                value={text.text}
                placeholder={hint}
                autoFocus={writing}
                onCommit={(next, was) => {
                  if (added?.node) return act.writeAdded(store, added.key, next, was)
                  act.setText(store, id, next, was)
                  store.set({ growing: null })
                }}
                onDraft={grow}
                onEscape={() => (document.activeElement as HTMLElement | null)?.blur()}
              />
            ) : (
              // As many lines as the card holds, the last one ending in an ellipsis when there are more; selected, its words
              // scroll instead, as its field does.
              <p
                className={`${text.text.trim() ? '' : 'none'}${selected ? ' scroll' : ''}`}
                style={selected ? undefined : { WebkitLineClamp: lines }}
              >
                {text.text.trim() || hint}
              </p>
            )}
          </div>
        )}
        {/* Too far to draw a line from, as a picture's card at that tier has no port either. */}
        {near && !note && !waiting && (
          <span
            className={`card2d-out text${feeds ? ' fed' : ''}`}
            style={{ top: rect.h / 2 }}
            data-port={id}
            data-tip="拖到图片或视频卡片"
          >
            <TextGlyph />
          </span>
        )}
        {pulse && <PulseRing key={pulse.n} pulse={pulse} />}
      </div>
      {waiting && !added.notMade && (
        <div className="card2d-under">
          <MakingBadge dot={tier !== 'full'} />
        </div>
      )}
      {added?.notMade &&
        (tier === 'full' ? (
          <NotMadeBand notMade={added.notMade} under />
        ) : (
          <div className="card2d-under">
            <NotMadeDot notMade={added.notMade} />
          </div>
        ))}
    </div>
  )
}, sameProps)

/**
 * The card of a node that is not a picture: a plugin's, whose page module draws it in the card by its type's id, or one
 * the canvas cannot draw, which says why and offers the way out.
 */
export const OtherCard = memo(function OtherCard({
  store,
  id,
  rect,
  tier,
  titled = true,
  selected,
  view,
}: {
  store: Store
  id: string
  rect: Rect
  tier: Tier
  /** Its title row says its name (`Drawn`). */
  titled?: boolean
  selected: boolean
  view: NodeTypeView
}) {
  const node = useStore(store, (s) => s.doc.nodes[id])
  if (!node) return null
  const plugin = pluginOf(node.type)
  const why = (
    <div className="card2d-why">
      <MissingWhy id={id} view={view} store={store} />
    </div>
  )
  const near = tier === 'full' || tier === 'compact'
  return (
    <div
      className={`node card2d other${view.kind === 'undrawn' ? '' : ' missing'}${selected ? ' selected' : ''}`}
      data-node={id}
      data-tier={tier}
      style={placed(rect, tier)}
    >
      {near && <TitleRow icon={<Plugin />} name={view.title} titled={titled} />}
      <div className="card2d-box" style={{ height: rect.h }}>
        <AgentMark store={store} place={id} />
        {near &&
          (view.kind === 'undrawn' ? (
            <PluginMount
              store={store}
              plugin={plugin}
              component={node.type.slice(plugin.length + 1)}
              props={{ id, params: node.params }}
              fallback={why}
            />
          ) : (
            why
          ))}
      </div>
    </div>
  )
}, sameProps)
