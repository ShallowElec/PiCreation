/**
 * A card reads its own node and run from the store, so a change to one node draws that card again and no other.
 * How much of it is drawn, its `tier`, comes from NodesLayer, which changes it only once a zoom settles.
 */
import { assetUrl, thumbUrl, type RunState } from '@picreation/kernel/shared/api'
import type { Presence } from '@picreation/kernel/shared/auth'
import { onColab } from '@picreation/kernel/shared/calls/colab'
import type { CreativeSource } from '@picreation/kernel/shared/creativePlan'
import {
  cardTitle,
  modelInputs,
  nameFromPrompt,
  PROMPT,
  promptOf,
  readImage,
  shownResult,
  stepChain,
  storedTextMode,
  takes,
  titleAt,
  type Freshness,
  type ImageParams,
  type Offering,
  type Recipe,
  type Result,
  type Role,
  type Socket,
} from '@picreation/kernel/shared/image'
import { kindOf, stillOf } from '@picreation/kernel/shared/media'
import type { ShownPlaces } from '@picreation/kernel/shared/places'
import { roleHue } from '@picreation/kernel/shared/roles'
import { studioSummary } from '@picreation/kernel/shared/studio'
import { composePrompt, readText, type TextMode } from '@picreation/kernel/shared/text'
import type { ThumbWidth } from '@picreation/kernel/shared/thumbs'
import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react'
import * as act from '../actions'
import type { ModelPick } from '../actions'
import { AgentMark } from '../agent/AgentMark'
import { marksOf } from '../agent/marks'
import { updateOnCard } from '../film/settingPictures'
import { StartProgress } from '../firstRun/start'
import { useHover } from '../hover'
import { Film, Generate, Headphones, Heart, Picture } from '../icons'
import { creationTitle, modelTitle } from '../labels'
import { useKeyOf } from '../registry'
import { holds, useStore, type Store } from '../store'
import { Unavailable } from '../ui/labels'
import { CardEnglish } from './EnglishPrompt'
import {
  BusyRun,
  cardInputIssue,
  addsOnly,
  CardInputs,
  CardRun,
  castLack,
  chooseModel,
  ControlRow,
  Failed,
  LacksMenu,
  LikeButton,
  OVER_STYLE,
  PromptField,
  PromptWith,
  placeStop,
  ResultsStrip,
  SettingTags,
  stripFits,
  runOrFix,
  Stopped,
  unsupported,
  useLacks,
  useNeeding,
  useStopped,
  type CardActions,
  type LinkedInput,
} from './CardControls'
import { placed, sameProps, SeenTag, SnippetPort, TitleRow, type CommonCardProps } from './cards/CardFrame'
import { Badges } from './cards/PictureBadges'
import { RunOverlay } from './cards/RunOverlay'
import { ShotBadge } from './cards/ShotBadge'
import { useCast } from './hooks/useCast'
import { Clip, PulseRing, seeThrough, useDecodedSrc, type DropZones } from './ImageNode'
import { ModelTools, planForCard } from './ModelTools'
import { runBlocker } from './ModelPicker'
import { begun, cardOpen, openCard, paramsOpen } from './params'
import { InputPorts } from './Ports'
import { runLabel, saysCount, staleWhy } from './RecipeBar'
import { runLook } from './runLook'
import { AudioStrip } from './studio/AudioStrip'
import { StudioButton } from './studio/Studio'
import type { Pulse } from './view'
import { inputPort, readInputs } from './wires'

export { ArrivingCard } from './cards/ArrivingCard'
export { cardBox, drawnBox } from './cards/CardFrame'
export { DraftCard } from './cards/DraftCard'
export { OtherCard } from './cards/OtherCard'
export { RunOverlay } from './cards/RunOverlay'
export { TextCard } from './cards/TextCard'

interface CardProps extends CommonCardProps {
  /** The width of thumbnail the media loads, or null for its full file. */
  thumb: ThumbWidth | null
  /** It is the one thing selected: its run button shows, and it may be open. */
  solo: boolean
  /** The reviewed asset, not necessarily the result this card still shows. */
  recommended?: string | undefined
  freshness: Freshness
  /** A line or file being dragged onto it: the port it snaps to, and why each port would refuse it. */
  drop: DropZones | null
  /** The lines into it, as `inputsByNode` puts them. */
  wired: string
  /** It feeds another picture. */
  feeds: boolean
  /** A card to its left leaves room for an arrow but not the input's name. */
  crowded?: boolean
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
  store,
  id,
  p,
  made,
  mayEdit,
  src,
  done,
}: {
  store: Store
  id: string
  p: ImageParams
  made: number[]
  mayEdit: boolean
  src(asset: string): string
  done(): void
}) {
  const title = useStore(store, (s) => titleAt(s.doc, id)) ?? p.name
  const pick = (index: number) => {
    if (mayEdit && index !== p.current) void act.setCurrent(store, id, index)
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
            aria-label={`第 ${index + 1} ${r?.kind === 'video' || r?.kind === 'audio' ? '段' : '张'}`}
            data-tip={mayEdit ? '设为当前' : undefined}
            onClick={() => pick(index)}
          >
            {r?.kind === 'audio' ? (
              <AudioStrip media={r} name={title} compact />
            ) : (
              still && <img src={src(still)} alt={index === p.current ? title : ''} draggable={false} />
            )}
          </button>
        )
      })}
    </div>
  )
}

/** Only the card looks at the original: the result, its like and what leaves its port stay put. */
function EditVersions({
  original,
  edited,
  looking,
  look,
}: {
  original: Result
  edited: string
  looking: boolean
  look(before: boolean): void
}) {
  const [missing, setMissing] = useState(false)
  const tip = missing ? '原图未加载' : '查看原图（仅预览）'
  const detail = '喜欢标记属于整条结果，导出当前结果时使用成图'
  return (
    <div
      role="group"
      aria-label="编辑前后"
      className="card2d-versions"
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) look(false)
      }}
      onKeyDown={(e) => {
        if (e.key !== 'Escape' || !looking) return
        e.preventDefault()
        e.stopPropagation()
        look(false)
      }}
    >
      <button
        type="button"
        aria-label={missing ? tip : '查看原图'}
        aria-description={detail}
        data-tip={`${tip}。${detail}`}
        aria-pressed={looking}
        disabled={missing}
        onClick={() => look(true)}
      >
        {!missing && (
          <img
            src={thumbUrl(original.asset)}
            alt="原图"
            draggable={false}
            onError={() => {
              setMissing(true)
              look(false)
            }}
          />
        )}
        <span>{missing ? tip : '原图'}</span>
      </button>
      <button
        type="button"
        aria-label="查看成图"
        aria-description={detail}
        data-tip={`查看成图。${detail}`}
        aria-pressed={!looking}
        onClick={() => look(false)}
      >
        <img src={edited} alt="成图" draggable={false} />
        <span>成图</span>
      </button>
      {original.liked && (
        <span className="card2d-liked" role="img" aria-label="已喜欢此结果" data-tip={detail}>
          <Heart filled />
        </span>
      )}
    </div>
  )
}

/** The thumbnail is already on the card. Keep it until the larger picture decodes, or if that size fails. */
function OriginalPreview({ asset, url, title }: { asset: string; url: string; title: string }) {
  const small = thumbUrl(asset)
  const decoded = useDecodedSrc(asset, url, small)
  const [failed, setFailed] = useState<string>()
  return <img src={decoded === failed ? small : decoded} alt={`${title}（原图）`} draggable={false} onError={() => setFailed(decoded)} />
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
  const named = useStore(store, (s) => (p ? cardTitle(s.doc, p) : ''))
  const result = useMemo(() => p && shownResult(p), [p])
  const clip = result?.kind === 'video' ? result : undefined
  const audio = result?.kind === 'audio' ? result : undefined
  const still = result ? stillOf(result) : undefined
  const src = (asset: string) => (thumb ? thumbUrl(asset, thumb) : assetUrl(asset))
  // A dot shows no picture, so it loads none.
  const served = still && tier !== 'dot' ? src(still) : undefined
  // One just brought in shows as the page has it until then.
  const shown = useDecodedSrc(still, served, served && (act.inMemory(still) ?? served))
  const [failedSrc, setFailedSrc] = useState<string>()
  useEffect(() => {
    if (still && shown === served) act.seenFromKernel(still)
  }, [still, shown, served])
  const [hovered, setHovered] = useState(false)
  const hover = useHover(setHovered)
  // The 运行于 chooser, open while a run of a model not yet told where it runs asks first.
  const chosen = useStore(store, (s) => s.choosingPlace === id)
  const choosing = [chosen, (open: boolean) => store.set({ choosingPlace: open ? id : null })] as const
  const choosingModel = useStore(store, (s) => s.choosingModel === id)
  // A chooser open in the row goes with the row, so it does not come up in 更多参数 as the person zooms out.
  const rowed = useRef(false)
  useEffect(() => {
    if (rowed.current && tier !== 'full') {
      if (chosen) store.set({ choosingPlace: null })
      if (choosingModel) store.set({ choosingModel: null })
    }
    rowed.current = tier === 'full'
  }, [tier, chosen, choosingModel, store])
  // The 缺 N 项 menu, open while a run of a recipe that lacks a file or plugin shows what gets it instead. The card's run
  // button is the selection's only one while it is selected alone and drawn in full; only then does the run key open the
  // menu here.
  const needing = useNeeding(store, [id], solo && tier === 'full')
  const current = p?.results[p.current]
  const { provenance: made, note: first } = current?.made ?? {}
  // Of its edits the last that says something, as what is wrong there shows through those after it.
  const links = useMemo(() => p && stepChain(p), [p])
  const note = links?.findLast(({ step, used }) => step.on && used?.made.note)?.used?.made.note ?? first
  // A recipe the model cannot make needs attention even before the card is selected.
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
        const editable = role === 'control' && media && 'drawing' in media && media.drawing?.kind === p?.recipe?.control.kind
        return `${edge}\0${role}\0${sourceId ?? ''}\0${source?.name ?? '?'}\0${thumbAsset}\0${media?.width ?? ''}\0${media?.height ?? ''}\0${editable ? '1' : '0'}`
      })
      .join('\n')
  })
  const linkedInputs: (LinkedInput & CreativeSource)[] = useMemo(() => {
    if (!linkedKey) return []
    return linkedKey.split('\n').map((line) => {
      const [edge, role, sourceId, name, thumbAsset, width, height, editable] = line.split('\0') as [
        string,
        Role,
        string,
        string,
        string,
        string,
        string,
        string,
      ]
      return {
        key: edge,
        role,
        from: sourceId,
        name,
        still: thumbAsset || undefined,
        empty: !width,
        ...(width && height && { width: Number(width), height: Number(height) }),
        ...(editable === '1' && { editable: true }),
        ...(mayEdit ? { remove: () => void act.disconnect(store, edge) } : {}),
      }
    })
  }, [linkedKey, mayEdit, store])
  const cast = useCast(store, id)
  const planned = useMemo(
    () => (mayEdit && tier === 'full' && p?.recipe ? planForCard(backend, p.recipe, linkedInputs, cast) : null),
    [mayEdit, tier, p, backend, linkedInputs, cast],
  )
  const [justMade, seen] = useJustMade(p, run, selected)
  const detailed = tier === 'full' || tier === 'compact'
  const overview = justMade.length > 1 && detailed
  // The start it waits on, carried over from the new picture a press away made it from (`awaitingStart`).
  const awaited = useStore(store, (s) => s.awaitingStart?.picture === id)
  const starting = useStore(store, (s) => s.starting.has(id))
  const stopped = useStopped(store, id)
  const key = useKeyOf(store)
  // AgentMark follows the words and fade itself. Only gaining or losing the mark changes the card.
  const marks = marksOf(store)
  const marked = useSyncExternalStore(
    useCallback((listener) => marks.listen(id, listener), [marks, id]),
    () => !!marks.of(id),
  )
  const singleStill =
    detailed && !!shown && shown !== failedSrc && !overview && !clip && !audio && (p?.recipe?.output ?? 'image') === 'image'
  const recommended = !!props.recommended && props.recommended === result?.asset
  const active = selected || renaming || seenBy || marked || drop || dragTakes !== null || away || chosen || choosingModel || needing[0]
  // A missing model or a changed recipe affects the next run, not the picture already made. Keep actual problems in view.
  const attention = run || starting || awaited || stopped || note || held || unfit || recommended || planned?.plan.problem
  // What a linked picture or someone who comes along lacks, or what the model cannot do with them, is said on the card.
  const troubled = useMemo(() => {
    if (!p?.recipe) return false
    // Use the same inputs as CardInputs, without reading every edge in the document for each card.
    if (linkedInputs.some((i) => i.empty) || cast.some((one) => castLack(one, undefined)?.tone)) return true
    const roles: Socket[] = linkedInputs.map((i) => i.role)
    if (from) roles.push(PROMPT)
    for (const one of cast) for (const _asset of one.adds) roles.push('reference')
    return !!cardInputIssue(backend, p.recipe, roles)
  }, [p, linkedInputs, cast, from, backend])
  const artwork = singleStill && !troubled && !active && !attention && !links?.some(({ step, fresh }) => step.on && !fresh)
  // Nothing stands in the picture's place: what it is made from is written there.
  const has = useStore(store, (s) => begun(s, id))
  const free = !p?.results.length && !has
  // While the person has it open to write, a run someone else begins shows on its picture and closes nothing; their own does.
  const mine = useStore(store, (s) => s.ordered.includes(id) || s.starting.has(id) || s.awaitingStart?.picture === id)
  const [inHand, setInHand] = useState(false)
  const writing = solo && (free ? tier === 'full' : inHand && !mine)
  const asked = useStore(store, (s) => cardOpen(s, id))
  const noticeInPanel = useStore(store, (s) => solo && paramsOpen(s, id))
  const kept = useStore(store, (s) => s.openCard === id)
  // What asked for a setting lets go of it once it is made; the card stays open until the person closes it. Drawn too
  // small for its controls, it closes.
  useEffect(() => {
    if (tier !== 'full') {
      if (kept) store.set({ openCard: null })
    } else if (solo && (asked || writing) && !kept && !free) store.set({ openCard: id })
    setInHand(writing && !kept)
  }, [store, id, tier, solo, asked, writing, kept, free])
  const lacked = useLacks(store, artwork ? null : (p?.recipe ?? null), made)?.needs.length ?? 0
  const lacks = held?.engine ? 0 : lacked
  const busy = run?.state === 'running' || run?.state === 'queued'
  // Only a different file actually in use counts, not a mask, a draft or an output kept for undo.
  const original =
    singleStill && titled && !busy && !starting && !awaited && current && kindOf(current) === 'image' && current.asset !== still
      ? current
      : undefined
  const [peek, setPeek] = useState<Result>()
  // A new result, edit, or run ends the comparison before the next picture is drawn.
  if (peek && peek !== original) setPeek(undefined)
  if (!p) return null
  // Worded, in the run button's place in the control row, never at the prompt line's end: what the line ends with when
  // idle would take its place under the pointer as the run ends.
  const stop = busy && mayRun ? <BusyRun store={store} id={id} run={run} actions={actions} /> : undefined
  const liked = !!current?.liked
  const video = (p.recipe?.output ?? result?.kind) === 'video'
  const sound = !!audio || (!result && p.recipe?.output === 'audio')
  const transparent = !clip && seeThrough(p, peek?.asset ?? result?.asset)
  const className =
    `node card2d${selected ? ' selected' : ''}${seenBy ? ' seen' : ''}${liked ? ' is-liked' : ''}${dimmed ? ' dimmed' : ''}${away ? ' away' : ''}` +
    `${runClass(run)}${transparent ? ' see-through' : ''}${drop ? ' dropping' : ''}${dragTakes ? ' taking' : ''}` +
    `${singleStill ? ' still' : ''}${artwork ? ' artwork' : ''}${props.crowded ? ' crowded' : ''}`
  const dropHue = drop && !drop.choose && !drop.blockers[drop.zone] ? ({ '--hue': roleHue[drop.zone] } as CSSProperties) : undefined
  const ring = pulse && <PulseRing key={pulse.n} pulse={pulse} />
  const mark = marked && <AgentMark store={store} place={id} />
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
          <div className="card2d-media">
            {audio ? <AudioStrip media={audio} name={named} compact /> : shown && <img src={shown} alt={named} draggable={false} />}
          </div>
          {wiredInputs.size > 0 &&
            Array.from(wiredInputs.keys(), (role) => {
              const { x, y } = inputPort(rect, role)
              return <span key={role} className="card2d-in-arrow" aria-hidden style={{ left: x - rect.x, top: y - rect.y }} />
            })}
          {liked && <span className="card2d-liked-dot" role="img" aria-label="喜欢" />}
          {ring}
          {mark}
        </div>
      </div>
    )

  // Keep the automatic name in the document so a later prompt can still name the picture.
  const title = p.recipe && !renaming && p.name === nameFromPrompt('') ? (creationTitle(p.recipe) ?? named) : named
  const older = !artwork && p.results.length > 1
  const body = !artwork && tier === 'full'
  const recipe = body ? p.recipe : null
  const studio = recipe?.creation?.studio
  // A picture that has a prompt is written in its place while that is free, so the card is as large before as after.
  const writes = !!recipe && free && !studio && prompted(backend, p)
  const open = !!recipe && (asked || writing || (solo && !!studio))
  // A card with nothing in its picture's place shows its controls under the pointer too, which makes it no larger.
  const controls = open || (!!recipe && (free || !!studio) && hovered && !selected)
  const ended = stopped === null ? undefined : <Stopped said={stopped} />
  // One whose run the app was closed on says how to go on under the pointer, as one that failed does over its picture.
  const interrupted = run?.state === 'failed' && !!run.interrupted
  const runs = (solo || (hovered && !selected && interrupted)) && mayRun && !!recipe
  // The one selected's run button says what it lacks, and for the others the chip in that button's place. 不支持 it says
  // only when nothing before it in `recipeStop`'s order is; held back comes first there.
  const lacksSaid = runs || (lacks > 0 && (controls || needing[0]))
  const unfitSaid = runs && !lacks && !runBlocker(backend, p.recipe?.model ?? '')
  const go = () => runOrFix(store, id, actions, { choose: () => choosing[1](true), lacking: () => needing[1](true) })
  const own =
    open && solo && recipe ? (
      <fieldset disabled={!mayEdit}>
        <PromptField store={store} id={id} recipe={recipe} line asked {...(mayRun ? { run: go } : {})} />
      </fieldset>
    ) : (
      <Prompt p={p} words={words.trim()} fed={!!fromText} />
    )
  // The selection shows one 重试: the card's run button says it for a failed generation where it shows, but not for the
  // others that stopped with it. A failure of the edit steps is retried by running the steps alone, never by making the
  // picture again, which the run button does; an imported picture has no recipe to make it again from, and a task on
  // Google Colab was not of the recipe.
  const retry =
    run?.state !== 'failed' || !mayRun || onColab(run)
      ? undefined
      : run.kind === 'steps'
        ? (shown?: ShownPlaces) => void act.retrySteps(store, run, shown)
        : p.recipe && (!runs || run.retry?.all)
          ? run.retry
            ? () => void act.retryPicture(store, run)
            : go
          : undefined
  // A run the app was closed on did not fail: its badge says so, and the run button makes the picture again.
  const failed = tier === 'full' && run?.state === 'failed' && !run.interrupted ? run : undefined
  const strip = open && solo && older && !overview && stripFits(rect.h, !!clip || !!audio, !!failed)
  const over = strip || !!failed
  // The strip's 全部 says the count; a failure's band carries it.
  const count =
    older &&
    !strip &&
    !overview &&
    (tier === 'full' ? (
      <button
        className="card2d-count"
        aria-label={`浏览全部 ${p.results.length} 个结果`}
        data-tip={`浏览结果 ${key('review')}`}
        onClick={() => actions.review(id)}
      >
        {p.results.length}
      </button>
    ) : (
      <span className="card2d-count">{p.results.length}</span>
    ))
  // At the end of the closed card's line, where the run button stands on an open one too: what it takes to go on, and the
  // stop of a run in that place, worded, so a click as the run ends lands on that button again. The one selected on a
  // page that may not run keeps it greyed, so the page says why rather than seeming to lack one.
  const controlled = { store, id, run, freshness, made, also, go, needing }
  const greyed = (
    <span className="card2d-go blocked">
      <Unavailable look="card2d-run" reason="viewer" label="生成">
        <Generate />
        <span className="card2d-value">生成</span>
      </Unavailable>
    </span>
  )
  const halt = stop ?? ended
  const runSlot = (apart: 'all' | 'price') =>
    !recipe ? null : runs ? (
      (stop ?? <CardRun {...controlled} recipe={recipe} apart={apart} />)
    ) : (solo || hovered) && halt ? (
      halt
    ) : lacks > 0 && !solo && (controls || needing[0]) ? (
      <LacksMenu store={store} id={id} recipe={recipe} made={made} shown={needing} />
    ) : (
      solo && greyed
    )
  const counted = !saysCount(runLabel(run, freshness, recipe ?? { count: 1, output: 'image' }))
  const inputs = recipe && !studio && (open || free || troubled) && (
    <CardInputs
      store={store}
      model={recipe.model}
      takesNegative={takes(backend, recipe).negative}
      output={recipe.output}
      linked={linkedInputs}
      cast={cast}
      takeOff={(entityId) => void act.takeSettingOff(store, id, entityId)}
      update={(entityId) => updateOnCard(store, id, entityId)}
      hasPromptLink={!!fromText}
      expanded={open && solo}
      mayEdit={mayEdit}
      onFixModel={() => chooseModel(store, id)}
    />
  )
  const addsInChips = controls && !!recipe && addsOnly(backend, recipe, { linked: linkedInputs, cast, hasPromptLink: !!fromText })
  const line = studio ? (
    <span className="card2d-prompt">{studioSummary(studio)}</span>
  ) : solo && recipe && !open ? (
    <ClosedLine store={store} id={id} recipe={recipe} words={words} from={fromText} mode={storedTextMode(node)} />
  ) : from && fromText && recipe ? (
    <PromptWith
      store={store}
      target={open && solo ? id : undefined}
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
    own
  )
  return (
    <div className={className} data-node={id} data-tier={tier} style={placed(rect, tier, seenBy)}>
      <TitleRow
        icon={sound ? <Headphones /> : video ? <Film /> : <Picture />}
        name={title}
        rename={{ store, id }}
        renaming={renaming}
        titled={titled}
      >
        <SeenTag by={seenBy} />
        {/* At `compact` the name and the warnings need the room. */}
        {tier === 'full' && <ShotBadge store={store} shot={p.shotId} />}
        {!overview && !busy && !peek && recommended && (
          <span className="card2d-tag recommended" data-tip="小派推荐">
            推荐
          </span>
        )}
        {!artwork && (
          <Badges
            store={store}
            id={id}
            p={p}
            stale={busy ? null : staleWhy(freshness)}
            busy={busy}
            liked={liked && !original}
            lacks={lacksSaid ? 0 : lacks}
            unfit={unfitSaid ? null : unfit}
            held={runs ? null : held}
            compact={tier === 'compact'}
          />
        )}
        {original && shown && (
          <EditVersions
            key={original.asset}
            original={original}
            edited={shown}
            looking={!!peek}
            look={(before) => setPeek(before ? original : undefined)}
          />
        )}
      </TitleRow>
      <div className={`card2d-stack${dropHue ? ' drop' : ''}`} style={dropHue} {...hover}>
        {older && <span className="card2d-peek far" />}
        {older && <span className="card2d-peek" />}
        <div className="card2d-box">
          {mark}
          <div className="card2d-media" style={media}>
            {writes ? null : overview ? (
              <JustMade
                store={store}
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
            ) : audio ? (
              <AudioStrip key={audio.asset} media={audio} name={title} compact={tier !== 'full'} />
            ) : clip ? (
              <Clip
                key={clip.asset}
                result={clip}
                name={title}
                small={tier !== 'full'}
                playing={(hovered || selected) && !busy}
                hidden={false}
                src={src}
              />
            ) : peek ? (
              <OriginalPreview asset={peek.asset} url={src(peek.asset)} title={title} />
            ) : shown ? (
              <img src={shown} alt={title} draggable={false} onError={() => setFailedSrc(shown)} onLoad={() => setFailedSrc(undefined)} />
            ) : (
              // A run's state takes the empty picture's place, and the prompt field below asks for a description; so does
              // the start it waits on, as it did on the new picture's card.
              !busy &&
              (awaited ? (
                <StartProgress store={store} />
              ) : (
                <span className="card2d-empty">{sound ? <Headphones /> : video ? <Film /> : <Picture />}</span>
              ))
            )}
            {(run || starting) && <RunOverlay store={store} id={id} run={run} badge={!titled ? null : tier === 'full' ? 'words' : 'dot'} />}
            {!failed && count}
            {/* The one selected has it on its toolbar. */}
            {hovered && !selected && mayEdit && body && result && !overview && <LikeButton store={store} id={id} liked={liked} />}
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
          {body && (
            <div
              className={`card2d-body${writes ? ' in-place' : open && !free ? ' open' : ''}`}
              style={writes ? ({ '--media-h': `${rect.h}px` } as CSSProperties) : undefined}
            >
              {/* What the result did not follow, one line whatever its length: it takes 24 px of the room below the card,
                  which the control row leaves it while it does not show, and the gap to the next card while it does. */}
              {note && (
                <p className="quiet card2d-note" data-tip={note}>
                  {note}
                </p>
              )}
              <div className="card2d-line">
                {line}
                {mayEdit && !recipe && result && <StudioButton store={store} id={id} />}
                {!controls && solo && recipe && <SettingTags store={store} recipe={recipe} count={counted} />}
                {!controls && runSlot('price')}
              </div>
              {((solo && (open || !noticeInPanel)) || awaited) && recipe && !studio && <CardEnglish store={store} ids={id} />}
              {!addsInChips && inputs}
              {controls && recipe && (
                <div className="card2d-controls">
                  <ControlRow
                    store={store}
                    edit={act.pictureEdit(store, id)}
                    recipe={recipe}
                    node={id}
                    choosing={choosing}
                    tools={
                      <>
                        {addsInChips && inputs}
                        {open && solo && mayEdit && !fromText && prompted(backend, p) && !studio && <SnippetPort />}
                        {planned && (
                          <ModelTools
                            key={id}
                            target={id}
                            asset={!clip && !audio ? result?.asset : undefined}
                            planned={planned}
                            store={store}
                            recipe={recipe}
                            edit={act.pictureEdit(store, id)}
                            words={words}
                            from={fromText}
                            mode={storedTextMode(node)}
                          />
                        )}
                      </>
                    }
                    locked={!mayEdit}
                    count={counted}
                    stop={runs ? stop : halt}
                    run={runSlot('all')}
                    close={free || studio ? undefined : () => store.set({ openCard: null })}
                  />
                </div>
              )}
              {/* An imported picture has no run button for the stop of its steps to stand in place of. */}
              {!recipe && (solo || hovered) && halt && (
                <div className="card2d-controls">
                  <div className="card2d-row">{halt}</div>
                </div>
              )}
            </div>
          )}
          {p.recipe && (!p.recipe.creation?.studio || wired) && (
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
          {(!sound || feeds) && (
            <span
              className={`card2d-out${feeds ? ' fed' : ''}`}
              style={{ top: rect.h / 2 }}
              data-port={id}
              data-tip={video ? '拖出连线或新建视频' : '拖出连线或新建图片'}
            >
              {video ? <Film /> : <Picture />}
            </span>
          )}
          {ring}
        </div>
      </div>
    </div>
  )
}

/**
 * Whether the card of picture `p` accepts a prompt: driven by `modelInputs`, matching what the model and workflow
 * actually take.
 */
const prompted = (backend: Offering, p: ImageParams): boolean => !p.recipe || modelInputs(backend, p.recipe.model, p.recipe.output).prompt

/**
 * The line of a closed card that is the one selected: what its picture is made from, as it goes out with the text linked
 * to it, or its model where that takes no words. A click opens the card, with the keys in its prompt, as `P` does.
 */
function ClosedLine({
  store,
  id,
  recipe,
  words,
  from,
  mode,
}: {
  store: Store
  id: string
  recipe: Recipe
  words: string
  from: string | undefined
  mode: TextMode | undefined
}) {
  const key = useKeyOf(store)
  const text = useStore(store, ({ doc, promptDraft }) => {
    if (!from) return
    return promptDraft?.id === from ? promptDraft.text : readText(doc.nodes[from])?.text
  })
  const title = useStore(store, (s) => modelTitle(s.backend, s.models.models, recipe))
  const takesWords = useStore(store, (s) => modelInputs(s.backend, recipe.model, recipe.output).prompt)
  const said = takesWords ? (text === undefined ? words : composePrompt(words, text, mode)).trim() : title
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const tip = `${mayEdit ? '编辑' : '查看'}提示词和参数 ${key('prompt')}`
  return (
    <button
      type="button"
      className={`card2d-prompt${said ? '' : ' none'}`}
      aria-expanded={false}
      aria-description={tip}
      data-tip={tip}
      onClick={() => openCard(store, id)}
    >
      {said || '无提示词'}
    </button>
  )
}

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
