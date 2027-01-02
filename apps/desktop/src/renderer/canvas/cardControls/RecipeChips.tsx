import type { BackendInfo, BackendModel } from '@picreation/kernel/shared/api'
import {
  fitChange,
  placeOf,
  placesOf,
  readImage,
  shownResult,
  takes,
  unfitWords,
  type ImageParams,
  type Recipe,
} from '@picreation/kernel/shared/image'
import { kindOf } from '@picreation/kernel/shared/media'
import { useState, type ReactNode } from 'react'
import * as act from '../../actions'
import type { RecipeEdit } from '../../actions'
import { api } from '../../bridge'
import { Globe, Machine, Models, Monitor } from '../../icons'
import { lacksTier, modelTitle, tierName } from '../../labels'
import { jump, placeAt } from '../../places/places'
import { useStore, type Store } from '../../store'
import { BLOCKED, blockedTip, Unavailable } from '../../ui/labels'
import { Chip } from '../controls'
import { planOf, type ForRun } from '../engineTime'
import {
  engineBlocker,
  ModelMenu,
  PlaceChooser,
  placeName,
  recipeRows,
  runBlocker,
  taskRows,
  useOnlyPlace,
  type PlaceBlocker,
} from '../ModelPicker'
import { DurationItems, shapeOf, SizeItems, TierItems } from '../RecipeBar'
import { engineWay } from './run'

/** What the 模型 and 运行于 menus read, only while one is open, and where their 填写密钥 leads, closing it. */
function useMenuReads(store: Store, close: () => void) {
  return {
    store,
    doc: useStore(store, (s) => s.doc),
    info: useStore(store, (s) => s.backend),
    library: useStore(store, (s) => s.models.models),
    gpu: useStore(store, (s) => s.gpu),
    onKeys: (plugin: string) => {
      close()
      jump(store, placeAt('engine', plugin))
    },
  }
}

/** A recipe's 模型 chip's menu. */
function ModelChoice({
  store,
  edit,
  recipe,
  close,
  ...context
}: ForRun & { store: Store; edit: RecipeEdit; recipe: Recipe; close(): void }) {
  const reads = useMenuReads(store, close)
  return (
    <ModelMenu
      {...reads}
      {...context}
      listed={recipeRows(reads.info, recipe, edit.inputs?.(reads.doc) ?? edit.roles(reads.doc))}
      picked={recipe.model}
      tier={recipe.tier}
      pick={(model) => edit.set(fitChange(recipe, { model }, reads.info))}
      close={close}
    />
  )
}

/** The 模型 chip's menu of a field that picks a model for engine task `task`, as an edit step's does: 自动 or one that can. */
export function TaskModelChoice({
  store,
  task,
  model,
  pick,
  close,
}: {
  store: Store
  task: string
  model: string
  pick(model: string): void
  close(): void
}) {
  const reads = useMenuReads(store, close)
  return <ModelMenu {...reads} listed={taskRows(reads.info, task)} picked={model} auto tier="" pick={pick} close={close} />
}

/** The 运行于 chip's menu of `model`, named as `refs` record it where nothing here does, with what a run at `tier` costs at each place. */
export function PlaceChoice({
  store,
  model,
  refs,
  tier,
  close,
  ...context
}: ForRun & {
  store: Store
  model: string
  refs?: Recipe['refs']
  tier: string
  places?: readonly string[]
  close(): void
}) {
  const reads = useMenuReads(store, close)
  return (
    <PlaceChooser
      {...reads}
      model={model}
      {...context}
      close={close}
      {...(refs && { refs })}
      tier={tier}
      ask={placeOf(reads.info, model) === undefined}
      choose={(b) => void api.runOn(model, b).then(close, act.failed)}
    />
  )
}

/** In place of an action that opens a chooser, offer its one usable target. A press only saves the choice. */
export function PlaceAction({
  store,
  model,
  node,
  draft,
  places,
  look = 'chip warn',
  children,
}: ForRun & {
  store: Store
  model: string
  places?: readonly string[] | undefined
  look?: string
  children: ReactNode
}) {
  const info = useStore(store, (s) => s.backend)
  const doc = useStore(store, (s) => (node ? s.doc : undefined))
  const [saving, setSaving] = useState(false)
  const onlyPlace = useOnlyPlace(store, info)
  const recipe = doc && node ? readImage(doc.nodes[node])?.recipe : undefined
  const plan = doc && node && recipe ? planOf(doc, info, node, recipe) : draft
  const only = onlyPlace(model, plan?.recipe.tier ?? '', plan, places)
  if (!only) return children
  const explanation = `${only.away ? `${only.away}。` : ''}记住此选择，不会开始生成`
  return (
    <button
      key={only.backend}
      type="button"
      className={`${look} place-direct`}
      aria-label={only.label}
      aria-description={explanation}
      data-tip={`${only.label}。${explanation}。`}
      disabled={saving}
      onClick={() => {
        setSaving(true)
        void api
          .runOn(model, only.backend)
          .catch(act.failed)
          .finally(() => setSaving(false))
      }}
    >
      <span className="place-target">{saving ? '正在保存…' : `选用 ${only.name}`}</span>
      <span className="place-fee">
        {only.kind} {only.away && `${BLOCKED.disconnected} `}
        {only.cost}
      </span>
    </button>
  )
}

/** A chip's value, cut short with an ellipsis rather than wrapped, after its icon and before the chip's ⌄. */
export const Value = ({ icon, children }: { icon?: ReactNode; children: ReactNode }) => (
  <>
    {icon}
    <span className="card2d-value">{children}</span>
  </>
)

/**
 * A recipe's 质量 chip, on its card and in the inspector alike, `mixed` in its place where several pictures differ in
 * it. One the model has none of (`lacksTier`) says 不支持 and why, so the setting that keeps the recipe from running is
 * seen where it is changed; `bare`, on a card too narrow for that word, its colour and tip alone say it.
 */
export function TierChip({
  model,
  recipe,
  mixed,
  title = '质量',
  bare = false,
  set,
}: {
  model: BackendModel
  recipe: Recipe
  mixed?: string | undefined
  title?: string
  bare?: boolean
  set(patch: Partial<Recipe>): void
}) {
  const word = mixed ?? tierName(recipe.tier, model)
  const off = mixed === undefined && lacksTier(model, recipe.tier)
  return (
    <Chip
      label={
        <>
          <Value>{word}</Value>
          {off && !bare && <span className="card2d-warn">{BLOCKED.unsupported}</span>}
        </>
      }
      title={off ? blockedTip('unsupported', unfitWords.tier(model.name, word)) : title}
      warn={off}
    >
      {(close) => <TierItems model={model} recipe={recipe} mixed={mixed !== undefined} set={set} close={close} />}
    </Chip>
  )
}

/**
 * A recipe's 模型 chip, on its card and in the inspector alike: its model by name, opening the model picker. `shown`
 * opens and closes it from elsewhere too.
 */
export function ModelChip({
  store,
  edit,
  recipe,
  shown,
  ...context
}: ForRun & {
  store: Store
  edit: RecipeEdit
  recipe: Recipe
  shown?: readonly [boolean, (open: boolean) => void] | undefined
}) {
  const name = useStore(store, (s) => modelTitle(s.backend, s.models.models, recipe))
  // Its menu, as wide as its rows of details, opens at the chip, below or above it inside the window: opened beside the
  // card, as `wide` places one, it read as detached from what it changes.
  return (
    <Chip label={<Value icon={<Models />}>{name}</Value>} title={`模型：${name}`} menuClass="wide" {...(shown ? { shown } : {})}>
      {(close) => <ModelChoice {...context} store={store} edit={edit} recipe={recipe} close={close} />}
    </Chip>
  )
}

/** What a recipe's 运行于 chip says: where its model runs, or 未选运行位置 until it is told: the run button beside it says to choose. */
export function placeWord(backend: BackendInfo, recipe: Recipe): string {
  const at = placeOf(backend, recipe.model)
  return at === undefined ? '未选运行位置' : placeName(backend, at).name
}

/**
 * A recipe's 运行于 chip, on its card and in the inspector alike: where its model runs, by the kind of place, or
 * 未选运行位置 until it is told, opening the chooser. `choosing` opens and closes it from elsewhere too.
 */
export function PlaceChip({
  store,
  recipe,
  choosing,
  ...context
}: ForRun & {
  store: Store
  recipe: Recipe
  choosing?: readonly [boolean, (open: boolean) => void] | undefined
}) {
  const backend = useStore(store, (s) => s.backend)
  const envs = useStore(store, (s) => s.envs)
  const at = placeOf(backend, recipe.model)
  const where = at === undefined ? undefined : backend.backends.find((b) => b.id === at)
  const blocked = runBlocker(backend, recipe.model, envs)
  const place = placeWord(backend, recipe)
  const kind = where?.machine ? <Machine /> : where?.cloud ? <Globe /> : <Monitor />
  // Beside a run button the chip stays a way to inspect all locations, including those that need repair.
  const menu = (
    <Chip
      label={<Value icon={kind}>{place}</Value>}
      title={blocked?.reason ?? `运行于：${place}`}
      warn={!!blocked}
      wide
      {...(choosing ? { shown: choosing } : {})}
    >
      {(close) => <PlaceChoice {...context} store={store} model={recipe.model} refs={recipe.refs} tier={recipe.tier} close={close} />}
    </Chip>
  )
  return !choosing && at === undefined ? (
    <PlaceAction store={store} model={recipe.model} {...context}>
      {menu}
    </PlaceAction>
  ) : (
    menu
  )
}

/** What the chip of a recipe's shape says: its aspect, or a video's length, which takes its place. */
export const shapeWord = (recipe: Recipe): string =>
  recipe.output === 'video' ? `${recipe.duration} 秒` : shapeOf(recipe.width, recipe.height)

/** The shape picture `p` shows, where its edit steps gave it another than it was made in. */
export function editedShape(p: ImageParams | null): string | undefined {
  const [made, shown] = [p?.results[p.current], p && shownResult(p)]
  if (!made || !shown || kindOf(shown) !== 'image') return undefined
  const [from, now] = [made, shown].map((r) => shapeOf(r.width, r.height))
  return now === from ? undefined : now
}

/** A recipe's 画幅 chip, by its aspect, or that its picture is `shown` in once edited; or a video's 时长 in its place. */
export function ShapeChip({
  edit,
  recipe,
  model,
  shown,
  custom = true,
}: {
  edit: RecipeEdit
  recipe: Recipe
  model: BackendModel | undefined
  shown?: string | undefined
  /** Its menu takes a size typed in too, where 更多参数 is not there to. */
  custom?: boolean
}) {
  const video = recipe.output === 'video'
  return (
    <Chip
      label={<Value>{shown ?? shapeWord(recipe)}</Value>}
      title={video ? `视频时长 ${recipe.duration} 秒` : `${shown ? `编辑后 ${shown}，生成` : ''}尺寸 ${recipe.width} × ${recipe.height}`}
    >
      {(close) =>
        video ? (
          <DurationItems model={model} recipe={recipe} set={edit.set} close={close} />
        ) : (
          <SizeItems model={model} recipe={recipe} custom={custom} set={edit.set} close={close} />
        )
      }
    </Chip>
  )
}

/**
 * The model of `recipe`, and which of its chips have something to choose: 运行于, 质量, also where the recipe is at one
 * the model has none of (`off`), and its shape.
 */
export function choicesOf(backend: BackendInfo, recipe: Recipe) {
  const model = backend.models.find((m) => m.id === recipe.model)
  const taken = takes(backend, recipe)
  const off = lacksTier(model, recipe.tier)
  return {
    model,
    placed: hasPlace(backend, recipe.model),
    off,
    tiered: !!model && (model.tiers.length > 1 || off),
    sized: recipe.output === 'video' ? taken.duration : taken.size,
  }
}

/**
 * The chips of a new picture's recipe on the empty canvas (Starters), which has room for them all: 模型, 运行于, 画幅
 * and 质量. `choosing` opens and closes the 运行于 chooser from elsewhere too.
 */
export function RecipeChips({
  store,
  edit,
  recipe,
  choosing,
}: {
  store: Store
  edit: RecipeEdit
  recipe: Recipe
  choosing: readonly [boolean, (open: boolean) => void]
}) {
  const { model, placed, tiered, sized } = choicesOf(
    useStore(store, (s) => s.backend),
    recipe,
  )
  const draft = { recipe, sockets: [] }
  return (
    <>
      <ModelChip store={store} edit={edit} recipe={recipe} draft={draft} />
      {placed && <PlaceChip store={store} recipe={recipe} draft={draft} choosing={choosing} />}
      {sized && <ShapeChip edit={edit} recipe={recipe} model={model} />}
      {model && tiered && <TierChip model={model} recipe={recipe} title={`质量：${tierName(recipe.tier, model)}`} set={edit.set} />}
    </>
  )
}

/**
 * Whether `model` has a place to run: one is chosen, or a backend offers it. With none, its 运行于 has nothing to choose
 * from, which a card shows by leaving the chip out and the inspector by NoPlace.
 */
export const hasPlace = (backend: BackendInfo, model: string): boolean =>
  placeOf(backend, model) !== undefined || placesOf(backend, model).length > 0

/**
 * The inspector's 运行于 of a model that has no place to run (`hasPlace`): greyed where its chip would be, as 未安装,
 * beside the one way to a place, 去引擎与平台, as the 缺 N 项 menu offers it; a chooser with nothing in it never opens.
 * For a workflow whose engine is not there (`engineBlocker`), it says that engine's state and names it, and the way
 * leads to its card, or its remote machine's, unless only the owner sees to the engine, when there is no way. While the
 * backends are still found, none offering the model is no sign that none runs it, so it says they are starting.
 */
export function NoPlace({ store, recipe }: { store: Store; recipe: Recipe }) {
  const backend = useStore(store, (s) => s.backend)
  const plugins = useStore(store, (s) => s.plugins)
  const envs = useStore(store, (s) => s.envs)
  const principal = useStore(store, (s) => s.principal)
  const stop = engineBlocker({ backend, plugins, envs, principal }, recipe)
  const engine = stop?.engine
  const way = engineWay(plugins.plugins, stop)
  const told: NonNullable<PlaceBlocker['engine']> =
    engine ??
    (backend.starting ? { state: 'stopped', why: '引擎与平台正在启动' } : { state: 'uninstalled', why: '没有能运行这个模型的引擎或平台' })
  return (
    <span className="need-ways">
      <Unavailable look="chip" reason={told.state} why={told.why}>
        <Value icon={<Monitor />}>在哪里运行</Value>
      </Unavailable>
      {stop?.fix !== 'wait' && (
        <button className="link" onClick={() => jump(store, way.at)}>
          {way.label}
        </button>
      )}
    </span>
  )
}
