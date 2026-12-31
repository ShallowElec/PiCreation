/**
 * What a node card holds besides its picture: the prompt as a field and the control row of what most
 * runs need, shown while the pointer is on the card or it is the one picture selected; the results strip and the run
 * button, only for the one selected; and a failed run's reason with what fixes it, always. Each part reads the backend
 * and the project itself, and only while it is mounted, so the cards nobody is working on read neither.
 */
import type { RunState } from '@picreation/kernel/shared/api'
import { inputEdges, readImage, type Freshness, type Provenance, type Recipe } from '@picreation/kernel/shared/image'
import { useEffect, type ReactNode } from 'react'
import * as act from '../actions'
import type { ModelPick, RecipeEdit } from '../actions'
import { mayContinue } from '../chrome/queue'
import { Minus, Plus, Settings } from '../icons'
import { modelTitle, tierName } from '../labels'
import { useKeyOf } from '../registry'
import { useStore, type Store } from '../store'
import { BLOCKED } from '../ui/labels'
import { choicesOf, editedShape, ModelChip, PlaceChip, placeWord, ShapeChip, shapeWord, TierChip } from './cardControls/RecipeChips'
import { busy } from './cardControls/run'
import { busyText, RunButton } from './cardControls/RunButtons'
import { useRunGo, type RunText } from './cardControls/runCheck'
import { LacksMenu } from './cardControls/RunMenus'
import type { PicturePlan } from './engineTime'
import { paramsOpen, showParams } from './params'
import { othersOf, runLabel } from './RecipeBar'

export { CardInputs, castLack, castTip, mostReferences, OlderVersion, type LinkedInput } from './cardControls/CardInputs'
export { FullWords, PromptField, PromptWith } from './cardControls/Prompt'
export {
  hasPlace,
  ModelChip,
  NoPlace,
  PlaceChip,
  PlaceChoice,
  RecipeChips,
  TaskModelChoice,
  TierChip,
  Value,
} from './cardControls/RecipeChips'
export { Failed, LikeButton, modelNameOf, OVER_STYLE, ResultsStrip, stripFits } from './cardControls/Results'
export {
  cardInputIssue,
  chooseModel,
  choosePlace,
  draftBlocker,
  engineWay,
  placeStop,
  recipeStop,
  runAll,
  runOrFix,
  startsFrom,
  stopOf,
  unsupported,
  type CardActions,
} from './cardControls/run'
export {
  BusyRun,
  cancelLabel,
  DraftGo,
  isStopping,
  isUnanswered,
  RESTART,
  RESTART_TIP,
  RunButton,
  RunGo,
  Stopped,
  useStopped,
} from './cardControls/RunButtons'
export { draftText, useLacking, useLacks, useRunGo, type RunText } from './cardControls/runCheck'
export { askNeeds, LacksMenu, useNeeding } from './cardControls/RunMenus'
export { BudgetLeft, RunAll, RunSummary, unitOf } from './cardControls/RunSummary'

/** The gap between two parts of the row, and in a tight row (canvas2d.css), and the card's padding on both sides of it. */
const GAP = 6
const TIGHT = 4
const PAD = 24
/** Whether parts of `widths` fit in one row of a card `w` wide, `gap` apart. */
const fits = (widths: (number | false)[], w: number, gap = GAP) => {
  const shown = widths.filter((n) => n !== false)
  return shown.reduce((a, b) => a + b, 0) + gap * (shown.length - 1) + PAD <= w
}

/**
 * About how wide `text` sets at `size` px: a Chinese character a square, a space under a third, a figure or letter 0.6
 * of it (the button sets figures of one width). Rather over than under, so that what is said to fit does.
 */
const textWidth = (text: string, size: number): number =>
  [...text].reduce((w, c) => w + size * (c === ' ' ? 0.3 : /[\u2e80-\uffef]/.test(c) ? 1 : 0.6), 0)

/**
 * The world px of the parts of the control row that take the same room whatever they say: the 数量 stepper; ⚙, a
 * made picture's button or a new picture's menu chip while it shows its icon alone; and the least 模型 and 运行于
 * shrink to, cutting their names (canvas2d.css). Every other part is measured by its words.
 */
const PART = { count: 68, more: 26, menu: 32, shared: 72 }

/** The world px a chip of the row takes: its padding, `text` at 12 px, and ⌄ with the gap before it (canvas2d.css). */
const chipWidth = (text: string): number => 18 + textWidth(text, 12) + 19
/** The world px of an icon in a chip with the gap after it, which a chip that says words beside its icon adds. */
const ICON = 19

/** The run button's least width, its icon, and its padding and gaps in a row and in a tight one (canvas2d.css). */
const GO = { least: 96, icon: 15, pad: 22, gap: 6, tightPad: 16, tightGap: 4 }

/** The dot a `brief` row draws of the run button's badge (canvas2d.css). */
const DOT = 8

/**
 * The world px run button `t` takes: with its estimate, unless not `priced`, its badge a dot if `brief`, and closer, as
 * a `tight` row sets it.
 */
function runWidth(t: RunText, tight = false, priced = true, brief = false): number {
  const gap = tight ? GO.tightGap : GO.gap
  const estimate = priced && t.estimate ? gap + textWidth(t.estimate, 12) : 0
  const badge = t.badge ? gap + (brief ? DOT : 16 + textWidth(t.badge, 12)) : 0
  return Math.max(GO.least, (tight ? GO.tightPad : GO.pad) + GO.icon + gap + textWidth(t.word, 13) + estimate + badge)
}

/**
 * What a row too narrow for all its parts gives up, in turn, so that the run button's word is never cut: first its gaps
 * close (tight); then the button's estimate goes, which its tip and the inspector's foot still say, or, being a price,
 * goes to another row (`ControlRow`); then, from BARE on, its
 * badge is a dot, whose words its tip says, or, for 缺 N 项 of a row of two, goes to the first row; then 比例 or 时长 goes, then the word 不支持 of a 质量 the
 * model has none of, whose colour and tip still say it, then 质量. What went, 更多参数 holds (`LeftOut`), so ⚙ never goes.
 */
const GIVING = [
  { tight: false, priced: true, shape: true, off: true, tier: true },
  { tight: true, priced: true, shape: true, off: true, tier: true },
  { tight: true, priced: false, shape: true, off: true, tier: true },
  { tight: true, priced: false, shape: true, off: true, tier: true },
  { tight: true, priced: false, shape: false, off: true, tier: true },
  { tight: true, priced: false, shape: false, off: false, tier: true },
  { tight: true, priced: false, shape: false, off: false, tier: false },
]
const BARE = 3

/**
 * Which of 比例 (or a video's 时长) and 质量 a row left out, for 更多参数 or a new picture's ⚙ menu, the only other way to
 * them; neither when the model takes no such setting, as a workflow that keeps its own size.
 */
export interface LeftOut {
  shape: boolean
  tier: boolean
}

/** How many pictures or clips one run may make. */
const MOST = 4

/** The world px the word 不支持 adds to a chip, with the gap before it (canvas2d.css). */
const OFF = 5 + textWidth(BLOCKED.unsupported, 12)

/**
 * ⚙ of picture `id`'s card: opens 更多参数, selecting it alone first (`solo` says it is), and closes it again, pressed
 * while it shows. A page that may not edit reads them there too, so it is never locked.
 */
export function PanelButton({ store, id, solo, select }: { store: Store; id: string; solo: boolean; select(id: string): void }) {
  const shown = useStore(store, (s) => paramsOpen(s, id))
  const key = useKeyOf(store)
  const open = solo && shown
  const label = `更多参数 ${key('inspector')}`
  return (
    <button
      className="card2d-icon"
      aria-label={label}
      aria-pressed={open}
      data-tip={label}
      onClick={() => {
        if (!solo) select(id)
        showParams(store, !open)
      }}
    >
      <Settings />
    </button>
  )
}

/**
 * The control row: 张数, 模型, 运行于, 质量 (for a model that has several, or not the recipe's), 比例 or, for a video, 时长 (for a model that
 * takes it, `takes`), `settings`, and `run` at the end, which says `runText`. On a card too narrow for all of them in
 * one row, each part measured by what it says, it is two: 模型 and 运行于, then the rest. A row too narrow still gives
 * up parts in the order GIVING says. A price is always in sight: on the run button; else beside the names, where they
 * leave it room; else on the button again, in the room of 比例 and 质量; else in a row of its own.
 * `choosing` opens and closes the 运行于 chooser, which a run that must first be told where opens. `locked`, on a page
 * that may not edit, greys all but `settings`.
 */
export function ControlRow({
  store,
  edit,
  recipe,
  w,
  run,
  apart,
  choosing,
  settings,
  settingsText,
  locked = false,
  runText,
  node,
  solo = false,
  draft,
  stop,
}: {
  store: Store
  edit: RecipeEdit
  recipe: Recipe
  w: number
  run?: ReactNode
  /**
   * What takes `run`'s place while the picture's run is under way or just stopped, never greyed with the rest: the stop
   * stays where the run button was, so a click as the run ends lands on that button again, not on something else.
   */
  stop?: ReactNode
  /** `run` with its 缺 N 项 apart from it, for a bare row of two, which puts `lacks` in the first row. */
  apart?: { lacks: ReactNode; run: ReactNode } | undefined
  /** What `run` shows; without it, the longest word a run button says of the recipe. */
  runText?: RunText
  choosing?: readonly [boolean, (open: boolean) => void]
  /**
   * ⚙: a made picture's opens the inspector (PanelButton), which holds what the row leaves out. A new picture not made
   * yet has none, so its settings are a menu of what the row left out too, which the row never leaves out itself.
   */
  settings: ReactNode | ((left: LeftOut) => ReactNode)
  /** What ⚙ says beside its icon, as a new picture's 对比 N, which widens it by its words and ⌄. */
  settingsText?: string | undefined
  locked?: boolean
  /** The picture whose row it is; none for one not made yet. */
  node?: string
  /** It is the one picture selected, whose 更多参数 holds what this row leaves out. */
  solo?: boolean
  draft?: PicturePlan
}) {
  const backend = useStore(store, (s) => s.backend)
  const { model, placed, off, tiered, sized } = choicesOf(backend, recipe)
  const { set } = edit
  // The model chooser, open while a port the model cannot take, or a recipe it cannot make, asks for another model.
  const modelChosen = useStore(store, (s) => node !== undefined && s.choosingModel === node)
  const choosingModel = [modelChosen, (open: boolean) => store.set({ choosingModel: open ? (node ?? null) : null })] as const
  const tierWord = tierName(recipe.tier, model)
  const unit = recipe.output === 'video' ? '段' : '张'
  const shared = (
    <span className="card2d-shared">
      <ModelChip
        store={store}
        edit={edit}
        recipe={recipe}
        node={node}
        draft={draft}
        {...(node !== undefined && { shown: choosingModel })}
      />
      {placed && <PlaceChip store={store} recipe={recipe} node={node} draft={draft} choosing={choosing} />}
    </span>
  )
  const count = (
    <span className="card2d-count-step" role="group" aria-label="数量" data-tip="数量">
      <button aria-label={`少一${unit}`} disabled={recipe.count <= 1} onClick={() => set({ count: recipe.count - 1 })}>
        <Minus />
      </button>
      <b>{recipe.count}</b>
      <button aria-label={`多一${unit}`} disabled={recipe.count >= MOST} onClick={() => set({ count: recipe.count + 1 })}>
        <Plus />
      </button>
    </span>
  )
  // Greyed in place on a page that may not edit; the fieldset draws no box of its own, so the row lays out the same.
  const lock = (parts: ReactNode) =>
    locked ? (
      <fieldset className="card2d-lock" disabled>
        {parts}
      </fieldset>
    ) : (
      parts
    )
  // The rows count the longest word the run button says of the recipe, without an estimate, whether it shows or not,
  // so a card keeps its rows as it is selected or left, and whether its estimate arrives or not; and its 缺 N 项, which
  // two rows have more room for.
  const longest: RunText = { word: runLabel(undefined, 'fresh', recipe), estimate: null }
  const going = useStore(store, (s) => (node === undefined ? undefined : s.runs.get(node)))
  const held = useStore(store, (s) => going !== undefined && mayContinue(s, going))
  const shown = stop && busy(going) ? busyText(going, held) : stop ? longest : (runText ?? longest)
  // One held after a restart has a stop sign after its 继续.
  const goWidth = (g: { tight: boolean; priced: boolean; brief: boolean }, t = shown) =>
    runWidth(t, g.tight, g.priced, g.brief) + (stop && held ? PART.more : 0)
  const first = [PART.shared, placed && PART.shared]
  const tierWidth = tiered && chipWidth(tierWord)
  const offWidth = off ? OFF : 0
  // A video's length takes its shape's place on the card; ⚙ still changes its shape.
  // A step that crops or extends the picture leaves it another shape than its recipe's.
  const edited = useStore(store, (s) => (node === undefined ? undefined : editedShape(readImage(s.doc.nodes[node]))))
  const shapeWidth = sized && chipWidth(edited ?? shapeWord(recipe))
  const menu = typeof settings === 'function'
  const gearWidth = settingsText ? ICON + chipWidth(settingsText) : menu ? PART.menu : PART.more
  // One row only where both names show whole: 运行于 takes up to half of what the two share (canvas2d.css).
  const title = useStore(store, (s) => modelTitle(s.backend, s.models.models, recipe))
  const [modelWidth, placeWidth] = [title, placeWord(backend, recipe)].map((n) => ICON + chipWidth(n)) as [number, number]
  const names = placed ? [Math.max(modelWidth, placeWidth), placeWidth] : [modelWidth]
  // The first row is laid out apart from the rest, so the second never borrows its leftover width.
  const whole = apart && runText?.badge ? { ...longest, badge: runText.badge } : longest
  const one = fits([...names, PART.count, tierWidth && tierWidth + offWidth, shapeWidth, gearWidth, runWidth(whole)], w)
  // Of two rows, the first gives where it is too narrow, so ⚙ stands there, which leaves the second room for the price
  // and the settings.
  const aloft = !one && fits([...first, !!apart && !!runText?.badge && 18 + textWidth(runText.badge, 12), gearWidth], w)
  // The room the names leave in the first row of two, which the time or price a run takes may stand in.
  const spare = (text: string) => !one && fits([...names, aloft && gearWidth, textWidth(text, 12)], w)
  // Give a measured time priority in a single row. With two rows it can move beside the engine instead.
  const ways = GIVING.map((g, i) => ({
    ...g,
    priced: g.priced || (one && !!shown.timing),
    apart: !one && !!apart && i >= BARE,
    brief: !apart && i >= BARE,
  }))
  const holds = (g: (typeof ways)[number]) =>
    fits(
      [
        ...(one ? names : []),
        PART.count,
        g.tier && tierWidth && tierWidth + (g.off ? offWidth : 0),
        g.shape && shapeWidth,
        !aloft && gearWidth,
        goWidth(g, g.apart ? { ...shown, badge: undefined } : shown),
      ],
      w,
      g.tight ? TIGHT : GAP,
    )
  const least = ways[ways.length - 1]!
  const price = shown.price && shown.estimate
  const room =
    (price
      ? (ways.find((g) => g.priced && g.shape && holds(g)) ??
        (spare(price) ? undefined : ways.map((g) => ({ ...g, priced: true })).find(holds)))
      : undefined) ??
    ways.find((g) => !(price && g.priced) && holds(g)) ??
    least
  const [shapeLeft, tierLeft] = [sized && !room.shape, tiered && !room.tier]
  useEffect(() => {
    if (!solo || node === undefined) return
    const was = store.state.rowLeft
    if (was?.id === node && was.shape === shapeLeft && was.tier === tierLeft) return
    store.set({ rowLeft: { id: node, shape: shapeLeft, tier: tierLeft } })
  }, [solo, node, shapeLeft, tierLeft, store])
  const gear = menu ? settings({ shape: shapeLeft, tier: tierLeft }) : settings
  const row = (
    <div
      className={[
        'card2d-row',
        room.tight && 'tight',
        room.brief && !!shown.badge && !stop && 'brief',
        room.tight && room.priced && shown.estimate && 'priced',
      ]
        .filter(Boolean)
        .join(' ')}
    >
      {lock(
        <>
          {count}
          {one && shared}
          {model && tiered && room.tier && (
            <TierChip model={model} recipe={recipe} title={`质量：${tierWord}`} bare={!room.off} set={set} />
          )}
          {sized && room.shape && <ShapeChip edit={edit} recipe={recipe} model={model} shown={edited} custom={node === undefined} />}
        </>,
      )}
      {!aloft && gear}
      {stop ?? lock(room.apart ? apart?.run : run)}
    </div>
  )
  if (recipe.creation?.studio)
    return (
      <div className="card2d-row">
        <span className="card2d-prompt">{model?.name ?? '本地模型未安装'}</span>
        {typeof settings !== 'function' && settings}
        {stop ?? lock(run)}
      </div>
    )
  const loose = !room.priced && !stop && (price || shown.timing) && shown.estimate
  const beside = loose && spare(loose)
  const estimate = loose && (beside || price) && (
    <span className="card2d-estimate" data-tip={shown.timing} aria-description={shown.timing}>
      {loose}
    </span>
  )
  const alone = !beside && estimate && <div className="card2d-row card2d-price">{estimate}</div>
  if (one)
    return (
      <>
        {alone}
        {row}
      </>
    )
  return (
    <>
      <div className="card2d-row">
        {lock(
          <>
            {shared}
            {room.apart && apart?.lacks}
          </>,
        )}
        {beside && estimate}
        {aloft && gear}
      </div>
      {alone}
      {row}
    </>
  )
}

/** The control row of the one picture selected, on a page that may run, with its run button (RunGo). */
export function SoloControls({
  store,
  id,
  recipe,
  w,
  made,
  run,
  freshness,
  also,
  go,
  choosing,
  needing,
  select,
  locked,
  stop,
}: {
  store: Store
  id: string
  recipe: Recipe
  w: number
  made: Provenance | undefined
  run: RunState | undefined
  freshness: Freshness
  also: ModelPick[] | undefined
  go(): void
  choosing: readonly [boolean, (open: boolean) => void]
  needing: readonly [boolean, (open: boolean) => void]
  select(id: string): void
  locked: boolean
  /** The run's stop while it is under way, in the run button's place (ControlRow). */
  stop?: ReactNode
}) {
  const doc = useStore(store, (s) => s.doc)
  const backend = useStore(store, (s) => s.backend)
  const others = othersOf(
    also,
    recipe,
    backend,
    inputEdges(doc, id).map((e) => e.role),
  )
  // Worked out here once, for the button and for the room the row gives it.
  const said = useRunGo(store, id, recipe, made, run, freshness, others)
  return (
    <ControlRow
      store={store}
      edit={act.pictureEdit(store, id)}
      recipe={recipe}
      node={id}
      solo
      w={w}
      run={<RunButton store={store} id={id} run={run} go={go} needing={needing} said={said} />}
      apart={
        said.needs
          ? {
              lacks: <LacksMenu store={store} id={id} recipe={recipe} made={made} shown={needing} />,
              run: <RunButton store={store} id={id} run={run} go={go} needing={needing} said={said} lacksApart />,
            }
          : undefined
      }
      runText={said.text}
      choosing={choosing}
      settings={<PanelButton store={store} id={id} solo select={select} />}
      locked={locked}
      stop={stop}
    />
  )
}
