/**
 * What a node card of the 2D canvas holds besides its picture: the prompt as a field and the control row of what most
 * runs need, shown while the pointer is on the card or it is the one picture selected; the results strip and the run
 * button, only for the one selected; and a failed run's reason with what fixes it, always. Each part reads the backend
 * and the project itself, and only while it is mounted, so the cards nobody is working on read neither.
 */
import { thumbUrl, type RunState } from '@picreation/kernel/shared/api'
import {
  fitChange,
  inputEdges,
  money,
  placeOf,
  placesOf,
  stillOf,
  type Freshness,
  type ImageParams,
  type Provenance,
  type Recipe,
} from '@picreation/kernel/shared/image'
import { readiness } from '@picreation/kernel/shared/readiness'
import type { ReactNode } from 'react'
import * as act from '../actions'
import { api } from '../bridge'
import { Again, Alert, ChevronDown, Close, Generate, Globe, Heart, Machine, Minus, Models, Monitor, Plus, Settings } from '../icons'
import { tierName } from '../labels'
import { placeAt } from '../places/places'
import { useKeyOf } from '../registry'
import { useStore, type Store } from '../store'
import { Chip, Text } from './controls'
import { useCheck } from './hooks/useCheck'
import type { NodeActions } from './ImageNode'
import { ModelMenu, PlaceChooser, placeName, runBlocker } from './ModelPicker'
import { checked, DurationItems, Fix, ReadinessChip, runLabel, shapeOf, SizeItems, TierItems, type Estimated } from './RecipeBar'
import { RunStatus } from './RunStatus'

/** What a card does that the canvas knows how: run a picture as its run button does, and review its results. */
export interface CardActions extends NodeActions {
  review(id: string): void
}

/**
 * From this card width, in world px, the control row is one row; narrower, 模型 and 运行于 take a row of their own. One
 * row needs about 450 px inside the card: the stepper 68, 模型 and 运行于 72 each at least, 比例 55, ⚙ 26, the run
 * button with its estimate 130, and the gaps.
 */
const ONE_ROW = 480
/** The most results the strip shows, the newest; 全部 reviews them all. */
const STRIP = 8
/** How many pictures or clips one run may make. */
const MOST = 4

/** The estimate on the run button: what a run costs where it is priced, else about how long it takes. */
function estimateText(e: Estimated | null): string | null {
  if (e?.costs.length) return e.costs.map(money).join(' + ')
  return e?.seconds === undefined ? null : `≈${Math.max(1, Math.round(e.seconds))}秒`
}

/** The prompt of the one picture selected, to edit: Enter makes it, Shift+Enter breaks the line, Esc leaves the field. */
export function PromptField({ store, id, recipe, run }: { store: Store; id: string; recipe: Recipe; run?: () => void }) {
  return (
    <Text
      className="card2d-field"
      value={recipe.prompt}
      placeholder="描述这张图，回车生成"
      onCommit={(prompt) => void act.setRecipe(store, id, { prompt })}
      onSubmit={(prompt) => void act.setRecipe(store, id, { prompt }).then(run)}
      onEscape={() => (document.activeElement as HTMLElement | null)?.blur()}
    />
  )
}

/** The 模型 chip's menu, which reads the project and the library only while it is open. */
function ModelChoice({ store, id, recipe, close }: { store: Store; id: string; recipe: Recipe; close(): void }) {
  const doc = useStore(store, (s) => s.doc)
  const backend = useStore(store, (s) => s.backend)
  const library = useStore(store, (s) => s.models.models)
  const gpu = useStore(store, (s) => s.gpu)
  return (
    <ModelMenu
      store={store}
      doc={doc}
      info={backend}
      library={library}
      gpu={gpu}
      recipe={recipe}
      roles={inputEdges(doc, id).map((e) => e.role)}
      fit={(patch) => void act.setRecipe(store, id, fitChange(recipe, patch, backend))}
      close={close}
      onKeys={(plugin) => {
        close()
        store.set({ place: placeAt('engine', plugin) })
      }}
    />
  )
}

/** The 运行于 chip's menu, likewise. */
function PlaceChoice({ store, recipe, close }: { store: Store; recipe: Recipe; close(): void }) {
  const doc = useStore(store, (s) => s.doc)
  const backend = useStore(store, (s) => s.backend)
  const library = useStore(store, (s) => s.models.models)
  const gpu = useStore(store, (s) => s.gpu)
  return (
    <PlaceChooser
      store={store}
      info={backend}
      doc={doc}
      library={library}
      gpu={gpu}
      model={recipe.model}
      tier={recipe.tier}
      ask={placeOf(backend, recipe.model) === undefined}
      choose={(b) => void api.runOn(recipe.model, b).then(close, act.failed)}
      onKeys={(plugin) => {
        close()
        store.set({ place: placeAt('engine', plugin) })
      }}
    />
  )
}

/** A chip's value, cut short with an ellipsis rather than wrapped, after its icon and before the chevron. */
const Value = ({ icon, children }: { icon?: ReactNode; children: ReactNode }) => (
  <>
    {icon}
    <span className="card2d-value">{children}</span>
    <ChevronDown />
  </>
)

/**
 * The control row: 张数, 模型, 运行于, 档位 (for a model that has tiers), 比例, 时长 (for a video), what the recipe lacks to
 * run (`needs`), ⚙, and `run` at the end. On a card narrower than ONE_ROW it is two rows: what makes the picture and where
 * (模型, 运行于, 档位, 时长, `needs`), then how many, its shape and the run button, which keeps the room for its estimate
 * that a third chip beside it would take.
 */
export function ControlRow({
  store,
  id,
  recipe,
  w,
  needs,
  run,
}: {
  store: Store
  id: string
  recipe: Recipe
  w: number
  needs?: ReactNode
  run?: ReactNode
}) {
  const backend = useStore(store, (s) => s.backend)
  const model = backend.models.find((m) => m.id === recipe.model)
  const at = placeOf(backend, recipe.model)
  const where = at === undefined ? undefined : backend.backends.find((b) => b.id === at)
  const blocked = runBlocker(backend, recipe.model)
  const set = (patch: Partial<Recipe>) => void act.setRecipe(store, id, patch)
  const video = recipe.output === 'video'
  const unit = video ? '段' : '张'
  const modelName = model?.name ?? (recipe.model || '未选')
  const place = at === undefined ? '选择运行位置' : placeName(backend, at).name
  const kind = where?.machine ? <Machine /> : where?.cloud ? <Globe /> : <Monitor />
  const shared = (
    <span className="card2d-shared">
      <Chip label={<Value icon={<Models />}>{modelName}</Value>} title={`模型：${modelName}`} wide>
        {(close) => <ModelChoice store={store} id={id} recipe={recipe} close={close} />}
      </Chip>
      {(at !== undefined || placesOf(backend, recipe.model).length > 0) && (
        <Chip label={<Value icon={kind}>{place}</Value>} title={blocked?.reason ?? `运行于：${place}`} warn={!!blocked} wide>
          {(close) => <PlaceChoice store={store} recipe={recipe} close={close} />}
        </Chip>
      )}
    </span>
  )
  const count = (
    <span className="card2d-count-step" title={`每次生成几${unit}`}>
      <button aria-label={`少一${unit}`} disabled={recipe.count <= 1} onClick={() => set({ count: recipe.count - 1 })}>
        <Minus />
      </button>
      <b>{recipe.count}</b>
      <button aria-label={`多一${unit}`} disabled={recipe.count >= MOST} onClick={() => set({ count: recipe.count + 1 })}>
        <Plus />
      </button>
    </span>
  )
  const tier = model && model.tiers.length > 1 && (
    <Chip label={<Value>{tierName(recipe.tier)}</Value>} title="档位：质量和速度">
      {(close) => <TierItems model={model} recipe={recipe} set={set} close={close} />}
    </Chip>
  )
  const shape = (
    <Chip label={<Value>{shapeOf(recipe.width, recipe.height)}</Value>} title={`尺寸 ${recipe.width}×${recipe.height}`}>
      {(close) => <SizeItems model={model} recipe={recipe} set={set} close={close} />}
    </Chip>
  )
  const length = video && (
    <Chip label={<Value>{`${recipe.duration} 秒`}</Value>} title="视频时长">
      {(close) => <DurationItems model={model} recipe={recipe} set={set} close={close} />}
    </Chip>
  )
  const more = (
    <button className="card2d-icon" aria-label="更多设置：种子、不要出现、对比和细节" onClick={() => store.set({ fullBar: true })}>
      <Settings />
    </button>
  )
  // The first row is laid out apart from the rest, so the second never borrows its leftover width.
  return w >= ONE_ROW ? (
    <div className="card2d-row">
      {count}
      {shared}
      {tier}
      {shape}
      {length}
      {needs}
      {more}
      {run}
    </div>
  ) : (
    <>
      <div className="card2d-row">
        {shared}
        {tier}
        {length}
        {needs}
      </div>
      <div className="card2d-row">
        {count}
        {shape}
        {more}
        {run}
      </div>
    </>
  )
}

/**
 * The control row of the one picture selected, on a page that may run: its run button with the estimate, none while a
 * run is under way, and what keeps the recipe from running, each with what fixes it.
 */
export function SoloControls({
  store,
  id,
  recipe,
  w,
  made,
  run,
  freshness,
  actions,
}: {
  store: Store
  id: string
  recipe: Recipe
  w: number
  /** Where the current result came from, which tells the files the recipe needs by their hashes. */
  made: Provenance | undefined
  run: RunState | undefined
  freshness: Freshness
  actions: CardActions
}) {
  const backend = useStore(store, (s) => s.backend)
  const library = useStore(store, (s) => s.models.models)
  const plugins = useStore(store, (s) => s.plugins.plugins)
  const check = useCheck(store, id, [])
  const key = useKeyOf(store)
  const blocked = runBlocker(backend, recipe.model)
  const ready = readiness(recipe, backend, library, plugins, made)
  const refusal = check?.find((c) => !c.result.ok)?.result.reason
  const estimate = blocked || refusal ? null : estimateText(checked(check, recipe.count))
  const label = runLabel(run, freshness)
  const busy = run?.state === 'running' || run?.state === 'queued'
  const needs = (
    <>
      {ready && 'needs' in ready && (
        <ReadinessChip store={store} state={ready} onUse={() => void (ready.fill && act.setRecipe(store, id, ready.fill))} />
      )}
      {blocked && <Fix store={store} blocker={blocked} onKeys={(plugin) => store.set({ place: placeAt('engine', plugin) })} />}
      {refusal && (
        <span className="card2d-tag warn" title={refusal}>
          无法运行
        </span>
      )}
    </>
  )
  const button = !busy && (
    <button className="card2d-run" disabled={!!blocked} title={blocked?.reason ?? `${label} ${key('run')}`} onClick={() => actions.run(id)}>
      {label === '生成' ? <Generate /> : <Again />}
      <span className="card2d-value">{label}</span>
      {estimate && <span className="card2d-estimate">{estimate}</span>}
    </button>
  )
  return <ControlRow store={store} id={id} recipe={recipe} w={w} needs={needs} run={button} />
}

/** The results of the one picture selected, newest last: a click shows one on the canvas, 全部 reviews them all. */
export function ResultsStrip({ id, p, mayEdit, review }: { id: string; p: ImageParams; mayEdit: boolean; review(): void }) {
  const shown = p.results.map((r, i) => ({ r, i, still: stillOf(r) })).slice(-STRIP)
  return (
    <div className="card2d-strip">
      {shown.map(({ r, i, still }) => (
        <button
          key={r.asset + i}
          className={i === p.current ? 'current' : undefined}
          disabled={!mayEdit}
          aria-label={`第 ${i + 1} ${r.kind === 'video' ? '段' : '张'}${r.liked ? '，喜欢' : ''}`}
          onClick={() => void act.setCurrent(id, i)}
        >
          {still ? <img src={thumbUrl(still)} alt="" draggable={false} /> : <span className="thumb-empty" />}
          {r.liked && <Heart filled />}
        </button>
      ))}
      <button className="card2d-all" aria-label={`检阅全部 ${p.results.length} 个结果`} onClick={review}>
        全部 {p.results.length}
      </button>
    </div>
  )
}

/** The heart on the picture under the pointer, which likes it or takes the like back. */
export function LikeButton({ store, id, liked }: { store: Store; id: string; liked: boolean }) {
  const key = useKeyOf(store)
  return (
    <button
      className={`card2d-like${liked ? ' on' : ''}`}
      aria-label={`${liked ? '取消喜欢' : '喜欢'} ${key('like')}`}
      onClick={() => void act.like(store, [id], !liked)}
    >
      <Heart filled={liked} />
    </button>
  )
}

/** A failed run: why, in a sentence, then 重试 and what the kernel offers to fix it, for a page that may run. */
export function Failed({
  store,
  id,
  run,
  mayRun,
  actions,
}: {
  store: Store
  id: string
  run: Extract<RunState, { state: 'failed' }>
  mayRun: boolean
  actions: CardActions
}) {
  return (
    <div className="card2d-error">
      <Alert />
      <RunStatus
        store={store}
        status={{ text: run.message, bad: true }}
        run={run}
        className="card2d-reason"
        {...(mayRun ? { onFix: (i: number) => actions.fix(id, i) } : {})}
      />
      {mayRun && (
        <button className="chip card2d-retry" onClick={() => actions.run(id)}>
          重试
        </button>
      )}
    </div>
  )
}

/** Cancels a run that waits or is under way. */
export const CancelRun = ({ id, actions }: { id: string; actions: CardActions }) => (
  <button className="card2d-icon" aria-label="取消" onClick={() => actions.cancel(id)}>
    <Close />
  </button>
)
