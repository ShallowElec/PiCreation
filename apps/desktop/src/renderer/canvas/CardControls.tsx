/**
 * What a node card holds besides its picture. One without a picture has its prompt and the controls most runs need in
 * the picture's place; one with a picture shows them under it, with its results, once it is opened, and until then a line
 * of the prompt and the run button, for the one selected; a failed run's reason with what fixes it shows always. Each
 * part reads the backend and the project itself, and only while it is mounted, so the cards nobody is working on read
 * neither.
 */
import type { RunState } from '@picreation/kernel/shared/api'
import { inputEdges, readImage, startingTier, type Freshness, type Provenance, type Recipe } from '@picreation/kernel/shared/image'
import type { ReactNode } from 'react'
import type { ModelPick, RecipeEdit } from '../actions'
import { ChevronUp, Settings } from '../icons'
import { lacksTier, tierName } from '../labels'
import { useKeyOf } from '../registry'
import { useStore, type Store } from '../store'
import { choicesOf, editedShape, ModelChip, PlaceChip, ShapeChip } from './cardControls/RecipeChips'
import { RunGo } from './cardControls/RunButtons'
import type { PicturePlan } from './engineTime'
import { paramsOpen, showParams } from './params'
import { othersOf } from './RecipeBar'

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
export { useLacking, useLacks, useRunGo } from './cardControls/runCheck'
export { askNeeds, LacksMenu, useNeeding } from './cardControls/RunMenus'
export { BudgetLeft, RunAll, RunSummary, unitOf } from './cardControls/RunSummary'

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
 * What a run is set to that is not where a new picture starts, as tags: 质量, and with `count` 数量, for where the run
 * button's word does not say it. Both change what a run takes and costs, and are set in 更多参数 alone. That the model has
 * no such 质量 is for the run button to say, or the title.
 */
export function SettingTags({ store, recipe, count }: { store: Store; recipe: Recipe; count: boolean }) {
  const model = useStore(store, (s) => s.backend.models.find((m) => m.id === recipe.model))
  const usual = useStore(store, (s) => startingTier(model?.tiers ?? [], s.settings.tier))
  const other = model && recipe.tier !== usual && (model.tiers.length > 1 || lacksTier(model, recipe.tier))
  const tier = other ? tierName(recipe.tier, model) : undefined
  return (
    <>
      {tier !== undefined && (
        <span className="card2d-tag" data-tip="质量">
          {tier}
        </span>
      )}
      {count && recipe.count > 1 && (
        <span className="card2d-tag" data-tip="数量">
          {recipe.count} {recipe.output === 'image' ? '张' : '段'}
        </span>
      )}
    </>
  )
}

/**
 * What a run is most often set to: 模型, 运行于, and 比例 or, for a video, 时长 (for a model that takes it, `takes`), then
 * `settings`, ⚙ with the rest; and under them the run's foot, `run` at its end, where the closed card has it too. Parts
 * that do not fit their line go to the next one: nothing is left out. `choosing` opens and closes the 运行于 chooser,
 * which a run that must first be told where opens. `locked`, on a page that may not edit, greys all but `settings` and
 * the way to `close` it.
 */
export function ControlRow({
  store,
  edit,
  recipe,
  run,
  choosing,
  settings,
  locked = false,
  node,
  draft,
  stop,
  count,
  close,
}: {
  store: Store
  edit: RecipeEdit
  recipe: Recipe
  run?: ReactNode
  choosing?: readonly [boolean, (open: boolean) => void]
  /** ⚙: a made picture's opens 更多参数 (PanelButton); that of a new picture not made yet, which has none, is a menu. */
  settings: ReactNode
  locked?: boolean
  /** The picture whose row it is; none for one not made yet. */
  node?: string
  draft?: PicturePlan
  /**
   * What takes `run`'s place while the picture's run is under way or just stopped, never greyed with the rest: the stop
   * stays where the run button was, so a click as the run ends lands on that button again, not on something else.
   */
  stop?: ReactNode
  /** Its 数量 is a tag, as the run button's word does not say it. */
  count: boolean
  /** Closes the card, where it can be. */
  close?: (() => void) | undefined
}) {
  const backend = useStore(store, (s) => s.backend)
  const { model, placed, sized } = choicesOf(backend, recipe)
  // The model chooser, open while a port the model cannot take, or a recipe it cannot make, asks for another model.
  const modelChosen = useStore(store, (s) => node !== undefined && s.choosingModel === node)
  const choosingModel = [modelChosen, (open: boolean) => store.set({ choosingModel: open ? (node ?? null) : null })] as const
  // A step that crops or extends the picture leaves it another shape than its recipe's.
  const edited = useStore(store, (s) => (node === undefined ? undefined : editedShape(readImage(s.doc.nodes[node]))))
  const key = useKeyOf(store)
  // Greyed in place on a page that may not edit; the fieldset draws no box of its own, so the row lays out the same.
  const lock = (parts: ReactNode) =>
    locked ? (
      <fieldset className="card2d-lock" disabled>
        {parts}
      </fieldset>
    ) : (
      parts
    )
  if (recipe.creation?.studio)
    return (
      <div className="card2d-row">
        <span className="card2d-prompt">{model?.name ?? '本地模型未安装'}</span>
        {settings}
        {stop ?? lock(run)}
      </div>
    )
  return (
    <>
      <div className="card2d-row card2d-chips">
        {lock(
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
          </span>,
        )}
        <span className="card2d-rest">
          {sized && lock(<ShapeChip edit={edit} recipe={recipe} model={model} shown={edited} custom={node === undefined} />)}
          {settings}
        </span>
      </div>
      <div className="card2d-row card2d-foot">
        {close && (
          <button className="card2d-icon" aria-label={`收起 ${key('escape')}`} data-tip={`收起 ${key('escape')}`} onClick={close}>
            <ChevronUp />
          </button>
        )}
        <SettingTags store={store} recipe={recipe} count={count} />
        {stop ?? lock(run)}
      </div>
    </>
  )
}

/** The run button of the one picture selected, on a page that may run: at the foot of its card, open or closed. */
export function CardRun({
  store,
  id,
  recipe,
  also,
  apart,
  ...run
}: {
  store: Store
  id: string
  recipe: Recipe
  made: Provenance | undefined
  run: RunState | undefined
  freshness: Freshness
  also: ModelPick[] | undefined
  apart: 'all' | 'price'
  go(): void
  needing: readonly [boolean, (open: boolean) => void]
}) {
  const doc = useStore(store, (s) => s.doc)
  const backend = useStore(store, (s) => s.backend)
  const others = othersOf(
    also,
    recipe,
    backend,
    inputEdges(doc, id).map((e) => e.role),
  )
  return <RunGo store={store} id={id} recipe={recipe} others={others} apart={apart} {...run} />
}
