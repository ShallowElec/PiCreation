/**
 * The inspector: a panel floating at the window's right edge, over the canvas, which never shrinks for it.
 * It holds every setting of what is selected that its card does not show, in sections that fold, and the selection's
 * one run button wherever its card shows none: at a smaller tier, for several pictures, for a frame. The sections are
 * the recipe bar's and the detail cards' own parts (RecipeBar.tsx, Layers.tsx), so both canvases change them together.
 * ‹ or I folds it to a tab on the edge, and it stays folded for every selection until opened again. It reads the backend
 * and the project only while something is selected, and checks a run only while it holds the run button.
 */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import type { ModelChoice } from '@picreation/plugin-api'
import { contributionId } from '@picreation/kernel/shared/appContributions'
import { thumbUrl, type BackendInfo } from '@picreation/kernel/shared/api'
import { onColab, type ColabPreview } from '@picreation/kernel/shared/calls/colab'
import {
  fitChange,
  freshness,
  currentInputs,
  inputEdges,
  inputName,
  isStale,
  money,
  offersFor,
  olderMade,
  placesOf,
  PROMPT,
  promptOf,
  promptSource,
  runRecipe,
  shownAsset,
  readImage,
  roleName,
  takes,
  type GenerationRecord,
  type ImageParams,
  type Recipe,
  type Result,
  type Socket,
  type Taken,
} from '@picreation/kernel/shared/image'
import { isPictureAsset } from '@picreation/kernel/shared/mediaId'
import { stepsOf } from '@picreation/kernel/shared/steps'
import { studioNativeSize, studioSummary } from '@picreation/kernel/shared/studio'
import type { Cell } from '@picreation/kernel/shared/sweep'
import type { ShownPrice } from '@picreation/kernel/shared/places'
import { currentValues, fieldPatch, fieldsProblem, listedModel, type FieldValue } from '@picreation/kernel/shared/modelFields'
import type { Worded } from '@picreation/kernel/shared/reason'
import { recipeTriggers } from '@picreation/kernel/shared/triggers'
import * as act from '../actions'
import { api } from '../bridge'
import type { ModelPick } from '../actions'
import {
  ColabLeft,
  colabRetries,
  ColabTarget,
  ColabWaiting,
  Problem,
  REMOTE_MACHINES,
  useColab,
  useColabPlan,
} from '../chrome/settings/Machines'
import { ChevronDown, Close, Copy, Film, Frame, Headphones, Models, Picture, Plugin } from '../icons'
import { bestTier, dateTime, lacksTier, modelTitle, toTier, vaeName } from '../labels'
import { jump, placeAt } from '../places/places'
import { useKeyOf } from '../registry'
import { holds, useStore, type Store } from '../store'
import { CountBadge, Stat } from '../ui/labels'
import {
  BusyRun,
  choosePlace,
  FullWords,
  hasPlace,
  ModelChip,
  modelNameOf,
  NoPlace,
  PlaceChip,
  placeStop,
  PromptField,
  PromptWith,
  ResultsStrip,
  RunAll,
  RunGo,
  runOrFix,
  RunSummary,
  TierChip,
  useNeeding,
  Value,
  type CardActions,
} from './CardControls'
import { Chip, Field, Text } from './controls'
import { castPatch, diffLine, inputsDiffer, recipeFieldOf, resultDifferences, settingsPatch, snippetDifference } from './differences'
import { StateRow } from './StateRow'
import { useCast } from './hooks/useCast'
import { useFailure, useRunStep } from './hooks/useCheck'
import { pluginFields, PluginFieldRows, type PluginFields } from './PluginRecipeFields'
import { SectionBody, useDetailBodies, useDetailSections } from './RecipeDetails'
import type { CardTiers } from './lod'
import { ModelMenu, placeName, recipeRows } from './ModelPicker'
import {
  CompareMenu,
  CountItems,
  DurationItems,
  FpsItems,
  othersOf,
  OutputItems,
  outputName,
  outputsOf,
  Rename,
  runsFree,
  SeedItems,
  shapeOf,
  SizeItems,
  startsInText,
  statusOf,
  Triggers,
  useQueuePlace,
  useRefusedPick,
} from './RecipeBar'
import { RunStatus } from './RunStatus'
import { SweepFields } from './SweepFields'
import { StudioButton } from './studio/Studio'

/** What the inspector shows: the one picture selected, several pictures, or the one frame selected with its pictures. */
export type Inspected =
  | { kind: 'picture'; id: string }
  /** Several cards selected, the pictures among them `ids`; `label` counts them all, texts too (「已选 3 项」). */
  | { kind: 'pictures'; ids: string[]; label: string }
  | { kind: 'frame'; id: string; name: string; members: string[] }

interface Props {
  store: Store
  inspected: Inspected
  /** The tier each card is drawn at: a picture's card holds its own run button only in full. */
  tiers: CardTiers
  actions: CardActions
  /** The other models the picture is made with too, as its 对比 picks them. */
  picks: Record<string, ModelPick[]>
  setPicks(id: string, also: ModelPick[]): void
  /** Makes picture `id`'s sweep grid of `cells`, in a frame named `title`. */
  sweep(id: string, cells: Cell[], title: string, prices: readonly (ShownPrice | undefined)[]): void
  /** The header's × (取消选择). */
  deselect(): void
  /** Opens the picture's page at its state `step`. */
  editStep?(step: string | null): void
}

export function Inspector(props: Props) {
  const { store, inspected } = props
  const folded = useStore(store, (s) => s.inspectorFolded)
  const name = useStore(store, (s) =>
    inspected.kind === 'pictures'
      ? inspected.label
      : inspected.kind === 'frame'
        ? inspected.name
        : (readImage(s.doc.nodes[inspected.id])?.name ?? ''),
  )
  const key = useKeyOf(store)
  if (folded)
    return (
      <button
        className="inspector-tab"
        aria-label={`展开参数面板 ${key('inspector')}`}
        data-tip={`展开参数面板 ${key('inspector')}`}
        onClick={() => store.set({ inspectorFolded: false })}
      >
        {inspected.kind === 'frame' ? <Frame /> : <Picture />}
        <span>{name}</span>
      </button>
    )
  // The panel stays as the selection changes, so it slides in once; what it holds is new for each selection, so each
  // opens at its top, not where the last one was scrolled to.
  return (
    <aside className="inspector" aria-label="参数面板">
      {inspected.kind === 'picture' ? (
        <PictureInspector key={inspected.id} {...props} id={inspected.id} />
      ) : inspected.kind === 'pictures' ? (
        <PicturesInspector key={inspected.ids.join(' ')} {...props} ids={inspected.ids} label={inspected.label} />
      ) : (
        <FrameInspector key={inspected.id} {...props} frame={inspected} />
      )}
    </aside>
  )
}

/** The panel's header, with what folds and closes it, its sections, and its foot when it holds one. */
function Panel({
  store,
  icon,
  name,
  mark,
  deselect,
  foot,
  children,
}: {
  store: Store
  icon: ReactNode
  name: ReactNode
  /** A state or a count after the name. */
  mark?: ReactNode
  deselect(): void
  foot?: ReactNode
  children?: ReactNode
}) {
  const key = useKeyOf(store)
  return (
    <>
      <header className="inspector-head">
        {icon}
        <span className="inspector-name">{name}</span>
        {mark}
        <button
          className="card2d-icon inspector-fold"
          aria-label={`收起参数面板 ${key('inspector')}`}
          data-tip={`收起参数面板 ${key('inspector')}`}
          onClick={() => store.set({ inspectorFolded: true })}
        >
          <ChevronDown />
        </button>
        <button className="card2d-icon" aria-label="取消选择 Esc" data-tip="取消选择 Esc" onClick={deselect}>
          <Close />
        </button>
      </header>
      {children && <div className="inspector-body">{children}</div>}
      {foot && <footer className="inspector-foot">{foot}</footer>}
    </>
  )
}

/**
 * A section that folds under its name, after `icon` if given, and stays folded for every selection, as this device
 * keeps it, or as `open` says and sets in its place; `locked` for a page that may not edit it.
 */
function Section({
  store,
  name,
  icon,
  locked = false,
  open,
  children,
}: {
  store: Store
  name: string
  icon?: ReactNode
  locked?: boolean
  open?: readonly [boolean, (open: boolean) => void]
  children: ReactNode
}) {
  const kept = useStore(store, (s) => s.foldedSections.includes(name))
  const folded = open ? !open[0] : kept
  const toggle = () => {
    if (open) return open[1](folded)
    const all = store.state.foldedSections
    store.set({ foldedSections: folded ? all.filter((n) => n !== name) : [...all, name] })
  }
  return (
    <section className="inspector-section">
      <button className="inspector-section-name" aria-expanded={!folded} onClick={toggle}>
        {icon ? (
          <span className="icon-title">
            {icon}
            {name}
          </span>
        ) : (
          name
        )}
        <ChevronDown />
      </button>
      {!folded && (
        <fieldset className="inspector-fields" disabled={locked}>
          {children}
        </fieldset>
      )}
    </section>
  )
}

/**
 * Opens picture `id`'s 参数网格 form in the inspector, as its card's 参数网格… and the command do: the panel unfolds if
 * folded, and its 对比与网格 section with it, which a page starts with folded.
 */
export function openSweep(store: Store, id: string): void {
  store.set({
    inspectorFolded: false,
    foldedSections: store.state.foldedSections.filter((n) => n !== '对比与网格'),
    sweeping: id,
  })
}

function PictureInspector({ store, id, tiers, actions, picks, setPicks, sweep, deselect, editStep }: Props & { id: string }) {
  const node = useStore(store, (s) => s.doc.nodes[id])
  const doc = useStore(store, (s) => s.doc)
  const run = useStore(store, (s) => s.runs.get(id))
  const backend = useStore(store, (s) => s.backend)
  const plugins = useStore(store, (s) => s.plugins)
  const envs = useStore(store, (s) => s.envs)
  const principal = useStore(store, (s) => s.principal)
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const mayRun = useStore(store, (s) => holds(s, 'run'))
  const own = useDetailBodies(store, id)
  const sections = useDetailSections(store)
  const tier = useSyncExternalStore(tiers.subscribe, () => tiers.of(id))
  // The 运行于 chooser, open while a run of a model not yet told where it runs asks first.
  const chosen = useStore(store, (s) => s.choosingPlace === id)
  const choosing = [chosen, (open: boolean) => store.set({ choosingPlace: open ? id : null })] as const
  // The foot's 缺 N 项 menu, which a run of the description's Enter opens while the recipe lacks something, and the run key
  // while the foot holds the picture's run button.
  const needing = useNeeding(store, [id], tier !== 'full')
  const sweeping = useStore(store, (s) => s.sweeping === id)
  const queue = useQueuePlace(store, id)
  const model = useStore(store, (s) => modelNameOf(s, id))
  const failure = useFailure(store, id, run)
  const step = useRunStep(store, id, run)
  const p = useMemo(() => readImage(node), [node])
  if (!p) return null
  const { recipe } = p
  const fresh = freshness(doc, id)
  const busy = run?.state === 'running' || run?.state === 'queued'
  const blocked = recipe ? placeStop({ backend, plugins, envs, principal }, recipe) : null
  // A result that no longer matches says why here as well as on its card's badge.
  const status =
    blocked && !busy
      ? { text: blocked.reason, bad: true }
      : busy || run?.state === 'failed' || isStale(fresh)
        ? statusOf(run, fresh, queue, failure?.line, step)
        : null
  const go = () => runOrFix(store, id, actions, { choose: () => choosePlace(store, id), lacking: () => needing[1](true) })
  const roles = inputEdges(doc, id).map((e) => e.role)
  const others = recipe ? othersOf(picks[id], recipe, backend, roles) : []
  const output = recipe?.output ?? p.results[p.current]?.kind
  const video = output === 'video'
  const made = p.results[p.current]?.made?.provenance
  // The card holds the run button only in full; elsewhere the inspector does, so the selection keeps exactly one. The
  // foot says what a run takes and lacks either way.
  const foot =
    recipe &&
    mayRun &&
    (tier === 'full' ? (
      <RunSummary store={store} id={id} recipe={recipe} made={made} others={others} needing={needing} />
    ) : busy ? (
      // Worded, in the run button's place: a bare stop sign in the foot reads as the panel's own close button.
      <>
        {queue && (
          <span className="inspector-summary">
            <Stat label="排队中" mono>
              第 {queue.position} 位
            </Stat>
            {queue.startsIn !== undefined && (
              <Stat label="开始" mono>
                {startsInText(queue.startsIn)}
              </Stat>
            )}
          </span>
        )}
        <BusyRun store={store} id={id} run={run} actions={actions} />
      </>
    ) : (
      <RunGo store={store} id={id} recipe={recipe} made={made} run={run} freshness={fresh} others={others} go={go} needing={needing} />
    ))
  return (
    <Panel
      store={store}
      icon={output === 'audio' ? <Headphones /> : video ? <Film /> : <Picture />}
      name={<Rename name={p.name} mayEdit={mayEdit} rename={(name) => act.rename(store, id, name)} />}
      deselect={deselect}
      foot={foot}
    >
      {status && (
        <Section store={store} name="状态">
          <RunStatus
            store={store}
            status={status}
            run={run}
            className="bar-status"
            model={model}
            {...(mayRun ? { onFix: (i, said) => actions.fix(id, i, said) } : {})}
          />
        </Section>
      )}
      {recipe?.output === 'image' && !recipe.creation?.studio && <ColabRun key={id} store={store} id={id} run={run} />}
      {p.results.length > 0 && (
        <Section store={store} name="结果">
          <ResultsStrip store={store} id={id} p={p} mayEdit={mayEdit} review={() => actions.review(id)} />
          <MadeStats store={store} made={p.results[p.current]?.made} />
          {mayEdit && !recipe?.creation?.studio && <StudioButton store={store} id={id} />}
        </Section>
      )}
      {recipe && p.current < p.results.length - 1 && (
        <OlderSettings key={p.results[p.current]?.asset} store={store} id={id} p={p} recipe={recipe} mayEdit={mayEdit} />
      )}
      {recipe && own && (
        <RecipeSections
          store={store}
          id={id}
          recipe={recipe}
          lastSeed={p.results[p.current]?.made?.seed}
          bodies={own.bodies}
          vae={own.vae}
          lackedVae={own.lackedVae}
          choosing={choosing}
          go={mayRun ? go : undefined}
          compare={
            <CompareSection
              store={store}
              id={id}
              recipe={recipe}
              others={others}
              setOthers={(also) => setPicks(id, also)}
              sweeping={[sweeping, (on) => store.set({ sweeping: on ? id : null })]}
              sweep={(...grid) => sweep(id, ...grid)}
              locked={!mayEdit}
            />
          }
          locked={!mayEdit}
        />
      )}
      {(p.results.length > 0 || stepsOf(p).length > 0) && <StateRow store={store} id={id} open={editStep} />}
      {sections.map((entry) => (
        <Section key={contributionId(entry)} store={store} name={entry.data.title}>
          <SectionBody store={store} id={id} entry={entry} />
        </Section>
      ))}
    </Panel>
  )
}

/** A confirmed, single-image Colab job. This bypasses local model availability but never bypasses the owner-only kernel check. */
function ColabRun({ store, id, run }: { store: Store; id: string; run: ReturnType<Store['state']['runs']['get']> }) {
  const doc = useStore(store, (s) => s.doc)
  const localOwner = useStore(store, (s) => s.serverState === undefined && holds(s, 'own') && holds(s, 'admin'))
  const { colab, setColab, error: unread } = useColab(store)
  const stopping = useStore(store, (s) => s.stopped.has(id))
  const [asset, setAsset] = useState<string | null>(null)
  const [preview, setPreview] = useState<ColabPreview | null>(null)
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<Worded | null>(null)
  const choices = useMemo(() => {
    const linked = currentInputs(doc, id).flatMap((input) => (input.asset && isPictureAsset(input.asset) ? [input.asset] : []))
    const shown = Object.keys(doc.nodes).flatMap((node) => {
      const value = shownAsset(doc, node)
      return value && isPictureAsset(value) ? [value] : []
    })
    return [...new Set([...linked, ...shown])]
  }, [doc, id])
  useEffect(() => {
    setAsset((chosen) => (chosen && choices.includes(chosen) ? chosen : (choices[0] ?? null)))
  }, [choices])
  const active = run !== undefined && run.state !== 'failed' && onColab(run)
  const vm = colab?.vm
  const login = colab?.cli === 'login'
  const available = !!colab?.available && colab.added && !colab.busy && !colab.blocked && !login
  const { fields, plan } = useColabPlan(available && !vm && !preview && !active, sending)
  if (!localOwner || (!active && !preview && !colab?.added && !colab?.pending.length)) return null
  const request = () => {
    if (!asset || (!vm && !plan)) return
    setSending(true)
    setError(null)
    const reply = plan ? api.colabPreview(id, asset, plan) : api.colabPreview(id, asset)
    void reply
      .then(
        (next) => setPreview(next),
        (reason: unknown) => setError(act.wordsOf(reason)),
      )
      .finally(() => setSending(false))
  }
  const generate = () => {
    if (!preview) return
    setSending(true)
    setError(null)
    void api
      .colabGenerate(preview.id)
      .then(
        () => {
          setPreview(null)
        },
        (reason: unknown) => {
          setPreview(null)
          setError(act.wordsOf(reason))
        },
      )
      .finally(() => setSending(false))
  }
  const changed = preview?.vm?.id !== vm?.id
  return (
    <Section store={store} name="Google Colab">
      {active && run ? (
        <div className="inspector-stats">
          {colab?.waiting?.kind === 'task' ? (
            <ColabWaiting wait={colab.waiting} />
          ) : (
            <>
              <Stat label={run.state === 'queued' ? '排队中' : '生成中'}>
                {run.state === 'running' ? `${Math.round(run.progress * 100)}%` : '等待中'}
              </Stat>
              {run.state === 'running' && run.phase && <Stat label="状态">{run.phase}</Stat>}
            </>
          )}
          <button className="link" disabled={stopping} onClick={() => act.stopRun(store, id)}>
            {stopping ? '正在取消…' : '取消'}
          </button>
        </div>
      ) : preview ? (
        <div className="machine-part">
          <img className="result-thumb" src={thumbUrl(preview.asset)} alt="底图预览" />
          <div className="inspector-stats">
            <Stat label="模型">Hugging Face · Stable Diffusion 1.5</Stat>
            <Stat label="尺寸">512 × 512</Stat>
            <Stat label="底图">1 张</Stat>
          </div>
          <Stat label="提示词">{preview.prompt}</Stat>
          <div className="inspector-stats">
            <Stat label="种子" mono>
              {preview.seed}
            </Stat>
            <Stat label="采样">DPM++ 2M · 20 步 · 强度 0.6 · CFG 7.5</Stat>
          </div>
          {preview.vm ? (
            <ColabTarget vm={preview.vm} />
          ) : (
            <p className="quiet">
              {preview.plan?.startAt ? `${dateTime(preview.plan.startAt)} ` : '立即'}申请 {preview.plan?.gpu ?? 'T4'}，任务结束即释放。
              {preview.plan && colabRetries(preview.plan)}
            </p>
          )}
          <p className="quiet">确认后将向个人 Colab 发送底图和提示词，可能消耗计算单元。</p>
          {changed && <Problem why="绑定的虚拟机已变化，请返回重新确认。" />}
          <div className="machine-remove">
            <button className="link" disabled={sending} onClick={() => setPreview(null)}>
              返回
            </button>
            <button className="pill primary" disabled={sending || !available || changed} onClick={generate}>
              {sending ? '正在提交…' : '确认并生成'}
            </button>
          </div>
        </div>
      ) : (
        <div className="machine-part">
          {asset && <img className="result-thumb" src={thumbUrl(asset)} alt="已选底图" />}
          {choices.length > 1 ? (
            <select aria-label="Colab 底图" value={asset ?? ''} onChange={(event) => setAsset(event.target.value)}>
              {choices.map((value, index) => (
                <option key={value} value={value}>
                  图片 {index + 1}
                </option>
              ))}
            </select>
          ) : null}
          {!asset && <p className="quiet">先在项目中选择一张图片。</p>}
          {vm ? <ColabTarget vm={vm} /> : fields}
          <Problem why={error ?? unread} />
          <Problem why={colab?.unread} />
          {colab?.pending.map((gpu) => (
            <ColabLeft key={gpu.id} gpu={gpu} onStatus={setColab} />
          ))}
          <button className="link" disabled={!asset || !available || sending || (!vm && !plan)} onClick={request}>
            {sending ? '正在准备…' : error ? '重试' : '用 Google Colab 生成'}
          </button>
          {!available && !colab?.blocked && (
            <div className="machine-remove">
              {colab?.waiting ? (
                <ColabWaiting wait={colab.waiting} />
              ) : (
                <p>{login ? '请先登录 Google。' : '请检查 Colab 设置，或等待当前任务结束。'}</p>
              )}
              <button className="link" onClick={() => jump(store, { ...placeAt('engine'), setting: REMOTE_MACHINES })}>
                查看远程机器
              </button>
            </div>
          )}
        </div>
      )}
    </Section>
  )
}

/**
 * The section of the fields of `recipe`'s model's own (`ModelChoice.fields`), under the model's name, with their values
 * in the recipe and why those do not fit them; none while the model has none, or no backend lists it. The values set
 * for another model's fields stay in the recipe unseen, for when it goes back to that model, and a field of this one
 * that shares an id with one of those shows its default (`currentValues`).
 */
function modelFieldsOf(backend: BackendInfo, recipe: Recipe): PluginFields | null {
  const listed = listedModel(backend, recipe.model)
  const own = listed?.model.fields
  if (!listed || !own?.length) return null
  const { model, plugin } = listed
  const values = currentValues(recipe)?.[plugin] ?? {}
  // A field's own title is what its control is labelled by; the model's is the one the author gave it.
  const fields = own.map(({ id, title, field, group }) => ({ id, field: { ...field, title }, ...(group === undefined ? {} : { group }) }))
  const problem = fieldsProblem(model, values)
  return { plugin, name: model.name, fields, values, ...(problem ? { problem } : {}) }
}

/**
 * What a model that keeps them runs with (`ModelChoice.fixed`), such as a workflow's checkpoint, sampler and scheduler:
 * each a label over its value, to read, as no setting changes them.
 */
function Fixed({ fixed }: { fixed: NonNullable<ModelChoice['fixed']> }) {
  return (
    <div className="inspector-stats">
      {fixed.model && <Stat label="大模型">{fixed.model}</Stat>}
      {fixed.sampler && (
        <Stat label="采样器" mono>
          {fixed.sampler}
        </Stat>
      )}
      {fixed.scheduler && (
        <Stat label="调度器" mono>
          {fixed.scheduler}
        </Stat>
      )}
    </div>
  )
}

/**
 * The sections of a picture's recipe: 提示词, 模型设置, 输入, LoRA, 输出, 高级, the model's own fields under its name, 对比与网格,
 * then the plugins' fields, each setting only where its model takes it (`takes`), as a workflow takes only those it
 * maps, and says what it keeps in 模型设置 instead (Fixed). 高级 holds the sampler's settings, the seed and the VAE, which
 * a first picture needs none of: it starts folded, and stays as the person last left it, wherever they sign in
 * (`Preferences.advanced`); a model that takes none of them has no 高级, and a VAE the recipe names that no file here
 * answers to stays in sight in 模型设置, as what the picture lacks. `bodies`, `vae` and `lackedVae` are its detail cards'
 * settings by layer, its VAE field and whether that field is such a VAE (useDetailBodies); `go` runs it, as Enter in its
 * description does, on a page that may run. `compare` is 对比与网格; without it, as on the page of one picture, which
 * makes no others beside it, all after 模型设置 waits folded under 更多参数.
 */
export function RecipeSections({
  store,
  id,
  recipe,
  lastSeed,
  bodies,
  vae,
  lackedVae,
  choosing,
  go,
  compare,
  locked,
}: {
  store: Store
  id: string
  recipe: Recipe
  lastSeed: number | undefined
  bodies: ReactNode[]
  vae: ReactNode
  lackedVae: boolean
  choosing: readonly [boolean, (open: boolean) => void]
  go: (() => void) | undefined
  compare?: ReactNode
  locked: boolean
}) {
  const doc = useStore(store, (s) => s.doc)
  const backend = useStore(store, (s) => s.backend)
  const library = useStore(store, (s) => s.models.models)
  const { entries } = useStore(store, (s) => s.contributions)
  const plugins = useStore(store, (s) => s.plugins.plugins)
  // The model chooser, open while a port the model cannot take asks for another model (chooseModel).
  const modelChosen = useStore(store, (s) => s.choosingModel === id)
  const choosingModel = [modelChosen, (open: boolean) => store.set({ choosingModel: open ? id : null })] as const
  const set = (patch: Partial<Recipe>, was?: Partial<Recipe>) => act.setRecipe(store, id, patch, was)
  const fit = (patch: Partial<Recipe>) => set(fitChange(recipe, patch, backend))
  const tierFailed = useStore(store, (s) => {
    const run = s.runs.get(id)
    return run?.state === 'failed' && run.kind === 'generate' && run.code === 'incompatible_tier'
  })
  const model = backend.models.find((m) => m.id === recipe.model)
  const offTier = lacksTier(model, recipe.tier)
  // The way out of a 质量 the model has none of, or that its engine refused.
  const better = model && (offTier || tierFailed) ? bestTier(model) : undefined
  const offers = offersFor(backend, recipe.model)
  const taken = takes(backend, recipe)
  const fields = modelFieldsOf(backend, recipe)
  const setField = (id: string, value: FieldValue, was?: FieldValue) => {
    const field = fields?.fields.find((f) => f.id === id)
    if (!fields || !field) return
    const having = (value: FieldValue) => fieldPatch(recipe, fields.plugin, recipe.model, { id, title: field.field.title }, value)
    set(having(value), was === undefined ? undefined : having(was))
  }
  const outputs = outputsOf(backend, recipe)
  // A text that feeds the picture's prompt shows by its own, before or after it, or in its place.
  const source = promptSource(doc, id)
  const video = recipe.output === 'video'
  const unit = video ? '段' : '张'
  const field = (label: string, chip: ReactNode) => <Field label={label}>{chip}</Field>
  const prompted = taken.prompt || !!source
  const lackedLoras = recipe.refs.some((r) => r.kind === 'lora')
  const advanced = useStore(store, (s) => s.preferences.advanced)
  const { text } = promptOf(doc, id, recipe)
  const cast = useCast(store, id)
  const sent = runRecipe(doc, id, recipe)
  const studio = recipe.creation?.studio
  if (studio) {
    const size = studioNativeSize(studio)
    return (
      <Section store={store} name="创作配方" locked={locked}>
        <strong>{studioSummary(studio)}</strong>
        {field('模型', modelTitle(backend, library, recipe))}
        {recipe.output === 'audio'
          ? field('时长', size.duration ? `${+size.duration.toFixed(2)} 秒` : '由台词决定')
          : field('尺寸', size.width + ' × ' + size.height)}
        {recipe.prompt && <FullWords label={studio.spec.kind === 'voice' ? '配音台词' : '全局提示词'} text={recipe.prompt} />}
        {model && model.tiers.length > 1 && field('质量', <TierChip model={model} recipe={recipe} set={set} />)}
        {taken.seed &&
          field(
            '种子',
            <Chip label={recipe.seed === null ? '随机' : String(recipe.seed)} title="固定种子可复现结果">
              {() => <SeedItems recipe={recipe} set={set} lastSeed={lastSeed} />}
            </Chip>,
          )}
        {!('steps' in studio.spec) && taken.steps && bodies[1]}
        {!locked && <StudioButton store={store} id={id} />}
      </Section>
    )
  }
  const own = (
    <>
      <PromptField store={store} id={id} recipe={recipe} asked {...(go ? { run: go } : {})} />
      <Triggers words={recipeTriggers(offers.loras, library, recipe.loras)} prompt={text} setPrompt={(prompt) => set({ prompt })} />
    </>
  )
  const first = (
    <>
      {(prompted || taken.negative) && (
        <Section store={store} name="提示词" locked={locked}>
          {prompted &&
            (source ? (
              <PromptWith
                store={store}
                target={id}
                onMode={locked ? undefined : (mode) => act.joinText(store, id, mode)}
                from={source.edge.from.node}
                mode={source.mode}
                prompt={text}
                settings={cast}
                own={own}
                stacked
                invalid={taken.prompt ? undefined : '当前工作流不接收提示词'}
                {...(locked ? {} : { unlink: () => void act.disconnect(store, source.edge.id) })}
              />
            ) : (
              <>
                {own}
                {sent.prompt !== text && <FullWords label="完整提示词" text={sent.prompt} />}
              </>
            ))}
          {taken.negative &&
            field(
              '反向提示词',
              <Text
                className="card2d-field"
                value={recipe.negative}
                placeholder="例如：文字、水印"
                onCommit={(negative, was) => set({ negative }, { negative: was })}
              />,
            )}
          {taken.negative && sent.negative !== recipe.negative && <FullWords label="完整反向提示词" text={sent.negative} />}
        </Section>
      )}
      <Section store={store} name="模型设置" locked={locked}>
        {outputs.length > 1 &&
          field(
            '类型',
            <Chip label={<Value>{outputName(recipe)}</Value>} title="输出类型">
              {(close) => <OutputItems outputs={outputs} recipe={recipe} set={fit} close={close} />}
            </Chip>,
          )}
        {field('模型', <ModelChip store={store} edit={act.pictureEdit(store, id)} recipe={recipe} node={id} shown={choosingModel} />)}
        {field(
          '运行于',
          hasPlace(backend, recipe.model) ? (
            <PlaceChip store={store} recipe={recipe} node={id} choosing={choosing} />
          ) : (
            <NoPlace store={store} recipe={recipe} />
          ),
        )}
        {model && (model.tiers.length > 1 || offTier) && field('质量', <TierChip model={model} recipe={recipe} set={set} />)}
        {model && better !== undefined && better !== recipe.tier && !locked && (
          <button className="link" onClick={() => set({ tier: better })}>
            {toTier(better, model)}
          </button>
        )}
        {lackedVae && vae}
        {model?.fixed && <Fixed fixed={model.fixed} />}
      </Section>
    </>
  )
  const rest = (
    <>
      <Section store={store} name="输入" locked={locked}>
        {bodies[4]}
      </Section>
      {/* Only where it applies: a recipe without LoRA, for a model that is offered none, has nothing to set there; one
          that names a LoRA no file here answers to shows it, to take it out. */}
      {((taken.loras && (recipe.loras.length > 0 || offers.loras.length > 0)) || lackedLoras) && (
        <Section store={store} name="LoRA" locked={locked}>
          {bodies[2]}
        </Section>
      )}
      <Section store={store} name="输出" locked={locked}>
        {taken.size &&
          field(
            '比例',
            <Chip label={shapeOf(recipe.width, recipe.height)} title={`尺寸 ${recipe.width} × ${recipe.height}`}>
              {(close) => <SizeItems model={model} recipe={recipe} set={set} close={close} />}
            </Chip>,
          )}
        {field(
          '数量',
          <Chip label={`${recipe.count} ${unit}`} title="数量">
            {(close) => <CountItems recipe={recipe} set={set} close={close} />}
          </Chip>,
        )}
        {video &&
          taken.duration &&
          field(
            '时长',
            <Chip label={`${recipe.duration} 秒`} title="视频时长">
              {(close) => <DurationItems model={model} recipe={recipe} set={set} close={close} />}
            </Chip>,
          )}
        {video &&
          taken.duration &&
          field(
            '帧率',
            <Chip label={`${recipe.fps} 帧/秒`} title="帧率">
              {(close) => <FpsItems model={model} recipe={recipe} set={set} close={close} />}
            </Chip>,
          )}
      </Section>
      {(taken.sampler || taken.steps || taken.cfg || taken.seed || (taken.vae && !lackedVae)) && (
        <Section store={store} name="高级" locked={locked} open={[advanced, (on) => act.savePreferences(store, { advanced: on })]}>
          {bodies[1]}
          {taken.seed &&
            field(
              '种子',
              <Chip label={recipe.seed === null ? '随机' : String(recipe.seed)} title="固定种子可复现结果">
                {() => <SeedItems recipe={recipe} set={set} lastSeed={lastSeed} />}
              </Chip>,
            )}
          {!lackedVae && vae}
        </Section>
      )}
      {fields && (
        <Section store={store} name={fields.name} locked={locked}>
          <PluginFieldRows group={fields} set={setField} />
        </Section>
      )}
      {compare}
      {pluginFields(entries, recipe.plugins, plugins).map((group) => (
        <Section key={group.plugin} store={store} name={group.name} icon={<Plugin />} locked={locked}>
          <PluginFieldRows
            group={group}
            set={(key, value, was) => {
              const having = (value: FieldValue) => ({ plugins: { ...recipe.plugins, [group.plugin]: { ...group.values, [key]: value } } })
              set(having(value), was === undefined ? undefined : having(was))
            }}
          />
        </Section>
      ))}
    </>
  )
  if (compare)
    return (
      <>
        {first}
        {rest}
      </>
    )
  return (
    <>
      {first}
      <details className="step-more">
        <summary>
          更多参数
          <ChevronDown />
        </summary>
        {rest}
      </details>
    </>
  )
}

/**
 * How a result was made, each a label over its value: its seed when it has one, how long it took and
 * what it cost, in the words of a run's estimate (`Estimate`); or that it was imported. Under them, what it did not
 * follow of its request.
 */
function CompareSection({
  store,
  id,
  recipe,
  others,
  setOthers,
  sweeping,
  sweep,
  locked,
}: {
  store: Store
  id: string
  recipe: Recipe
  others: ModelPick[]
  setOthers(others: ModelPick[]): void
  sweeping: readonly [boolean, (on: boolean) => void]
  sweep(cells: Cell[], title: string, prices: readonly (ShownPrice | undefined)[]): void
  locked: boolean
}) {
  const doc = useStore(store, (s) => s.doc)
  const backend = useStore(store, (s) => s.backend)
  const envs = useStore(store, (s) => s.envs)
  // A run refused for a model picked in 对比 flashes 对比, whose menu marks the model.
  const refused = useRefusedPick(store, id, others)
  const roles = inputEdges(doc, id).map((e) => e.role)
  // The form opened from the card's menu or the command is at the panel's foot, out of sight under the sections above it.
  const grid = useRef<HTMLSpanElement>(null)
  const swept = sweeping[0]
  useEffect(() => {
    if (swept) grid.current?.scrollIntoView({ block: 'start' })
  }, [swept])
  return (
    <Section store={store} name="对比与网格" locked={locked}>
      <Field label="对比">
        <Chip
          label={others.length ? `另用 ${others.length} 个模型` : '不对比'}
          title="同时用其他模型生成"
          warn={!!refused}
          pulse={refused?.n}
        >
          {() => (
            <CompareMenu
              backend={backend}
              envs={envs}
              recipe={recipe}
              roles={promptSource(doc, id) ? [...roles, PROMPT] : roles}
              also={others}
              refused={refused}
              toggle={(pick) =>
                setOthers(
                  others.some((o) => o.model === pick.model && o.tier === pick.tier)
                    ? others.filter((o) => o.model !== pick.model || o.tier !== pick.tier)
                    : [...others, pick],
                )
              }
            />
          )}
        </Chip>
      </Field>
      <span className="chip-wrap" ref={grid}>
        <button
          className="chip"
          aria-expanded={sweeping[0]}
          aria-description="按参数取值生成网格"
          data-tip="按参数取值生成网格"
          onClick={() => sweeping[1](!sweeping[0])}
        >
          <Value>参数网格</Value>
        </button>
      </span>
      {/* A sweep of a picture a text feeds varies the prompt it runs with, which a cell it changes then holds as its own. */}
      {sweeping[0] && (
        <SweepFields store={store} id={id} recipe={runRecipe(doc, id, recipe)} backend={backend} roles={roles} create={sweep} />
      )}
    </Section>
  )
}

/**
 * How a result was made, each a label over its value: its seed when it has one, how long it took and
 * what it cost, in the words of a run's estimate (`Estimate`); or that it was imported.
 */
function MadeStats({ store, made }: { store: Store; made: GenerationRecord | undefined }) {
  const backend = useStore(store, (s) => s.backend)
  return (
    <>
      <div className="inspector-stats">
        {made ? (
          <>
            {made.seed !== undefined && (
              <Stat label="种子" mono>
                {made.seed}
              </Stat>
            )}
            {made.ms !== undefined && <Stat label="用时">{(made.ms / 1000).toFixed(1)} 秒</Stat>}
            <Stat label="花费">{made.cost ? money(made.cost) : madeFree(backend, made) ? '免费' : '价格未知'}</Stat>
          </>
        ) : (
          <Stat label="来源">导入</Stat>
        )}
      </div>
      {made?.note && <p className="quiet">{made.note}</p>}
    </>
  )
}

/**
 * Whether result `made`, which recorded no cost, cost nothing: it was made where runs are free (`runsFree`), on the
 * backend its provenance names or, one that names none or one gone since, where its model runs. A platform that names
 * no price may still have charged for it.
 */
function madeFree(info: BackendInfo, made: GenerationRecord): boolean {
  const at = made.provenance && info.backends.find((b) => b.id === made.provenance?.backend.id)
  return at ? !at.cloud && !at.billed : runsFree(info, [made.recipe.model])
}

/** Result differences follow the fields taken by the model that made the result. */
const TAKEN_AS: Partial<Record<string, keyof Taken>> = {
  prompt: 'prompt',
  negative: 'negative',
  seed: 'seed',
  size: 'size',
  steps: 'steps',
  cfg: 'cfg',
  duration: 'duration',
  fps: 'duration',
  sampler: 'sampler',
  scheduler: 'sampler',
  shift: 'sampler',
  vae: 'vae',
  loras: 'loras',
}

/**
 * The recipe result `result` of picture `id`, `p`, was made with, to read, not to change: each field it was made with
 * differently than the picture's own recipe `own` marked, with its value then and now on hover, as 用这张的参数
 * (`children`) sets it (`resultDifferences`): with the seed as set, random or fixed, the picture's own prompt, and the
 * prompt marked as the text's where only the words of a text that feeds it make it differ. Only the settings its model
 * took show and are marked, as the recipe's sections show only those its model takes: a workflow takes only what it maps.
 */
function MadeWith({ store, id, result, own, children }: { store: Store; id: string; result: Result; own: Recipe; children: ReactNode }) {
  const doc = useStore(store, (s) => s.doc)
  const backend = useStore(store, (s) => s.backend)
  const library = useStore(store, (s) => s.models.models)
  const { entries } = useStore(store, (s) => s.contributions)
  const made = result.made
  if (!made) return null
  const { recipe } = made
  const nodeName = (n: string) => inputName(doc, n)
  // The result may have recorded the name of a VAE neither its backend nor the library knows any longer.
  const vaeOf = (r: Recipe) => vaeName(offersFor(backend, r.model), library, made.provenance?.models ?? [], r.vae)
  // Only those its model took, as its recipe's fields show them: a cloud platform's result was made with no sampler.
  const taken = takes(backend, recipe)
  const took = (field: string) => {
    const as = TAKEN_AS[field]
    if (as) return taken[as]
    // A value set for another model's own field is that model's (`currentValues`); a plugin's field goes with any model.
    const [, plugin, key] = /^plugins (\S+) (.+)$/.exec(field) ?? []
    if (plugin === undefined || key === undefined) return true
    const of = recipe.modelFields?.[plugin]?.[key]?.model ?? own.modelFields?.[plugin]?.[key]?.model
    return of === undefined || of === recipe.model
  }
  const names = {
    model: (r: Recipe) => modelTitle(backend, library, r),
    vae: vaeOf,
    node: nodeName,
    field: recipeFieldOf(backend.models, entries),
  }
  const diffs = resultDifferences(doc, id, result, own, names).filter((d) => took(d.field))
  const row = (key: string, label: string, fields: readonly string[], value: ReactNode, wide = false) => {
    const marked = diffs.filter((d) => fields.includes(d.field))
    return (
      <span
        key={key}
        className={`inspector-made${wide ? ' wide' : ''}${marked.length ? ' differs' : ''}`}
        data-tip={marked.map(diffLine).join('\n') || undefined}
      >
        <Stat label={label}>{value}</Stat>
      </span>
    )
  }
  const at = made.provenance?.backend.id
  const sampling = ['sampler', 'scheduler', 'vae', 'steps', 'cfg'] as const
  const samplingName = { sampler: '采样器', scheduler: '调度器', vae: 'VAE', steps: '步数', cfg: 'CFG' }
  const used = sampling.filter(took)
  // The settings without a row of their own say what differs in a row each, with their value then.
  const others = diffs.filter((d) => d.kind === 'settings' && !(sampling as readonly string[]).includes(d.field))
  return (
    <Section store={store} name="这张的参数">
      <div className="inspector-recipe">
        {taken.prompt && row('prompt', '提示词', ['prompt'], recipe.prompt || '无', true)}
        {row('model', '模型', ['model'], modelTitle(backend, library, recipe), true)}
        {row('at', '运行于', [], at ? placeName(backend, at).name : '未记录')}
        {taken.size && row('size', '尺寸', ['size'], `${recipe.width} × ${recipe.height}`)}
        {/* As set: the seed drawn is the 结果 section's. */}
        {taken.seed && row('seed', '种子', ['seed'], recipe.seed ?? '随机')}
        {used.map((f) => row(f, samplingName[f], [f], f === 'vae' ? vaeOf(recipe) : recipe[f]))}
        {[...new Map(made.inputs.map((i) => [`${i.node} ${i.role}`, i])).values()].map((i) =>
          row(`input ${i.node} ${i.role}`, roleName[i.role], [`input ${i.node}`], nodeName(i.node)),
        )}
        {others.map((d) => row(d.field, d.label, [d.field], d.values?.then))}
      </div>
      {children}
    </Section>
  )
}

/**
 * The settings of the older result picture `id` shows while they are not what it runs now (`olderMade`), marked where
 * they differ from its own recipe, and, on a page that may edit, 用这张的参数, which makes them its recipe in one undo
 * step and greys once nothing it sets differs. That ends `olderMade`, but the section stays until another result is
 * shown (the caller keys it by the result), so nothing moves up under the pointer that clicked it.
 */
export function OlderSettings({
  store,
  id,
  p,
  recipe,
  mayEdit,
}: {
  store: Store
  id: string
  p: ImageParams
  recipe: Recipe
  mayEdit: boolean
}) {
  const doc = useStore(store, (s) => s.doc)
  const [restored, setRestored] = useState(false)
  const result = p.results[p.current]
  const made = result?.made
  if (!result || !made || !(restored || olderMade(doc, id))) return null
  return (
    <MadeWith store={store} id={id} result={result} own={recipe}>
      {mayEdit && <UseSettings store={store} id={id} made={made} used={() => setRestored(true)} />}
    </MadeWith>
  )
}

/**
 * 用这张的参数: gives picture `id` back the recipe result `made` of it was made with, in one undo step, setting only what
 * differs (`settingsPatch`), and greyed once nothing it would set differs, as when only an input or a text's words do,
 * which its tip names.
 */
function UseSettings({ store, id, made, used }: { store: Store; id: string; made: GenerationRecord; used(): void }) {
  const doc = useStore(store, (s) => s.doc)
  const patch = settingsPatch(doc, id, made)
  const cast = castPatch(doc, id, made)
  const sets = Object.keys(patch).length > 0 || !!cast
  return (
    <button
      className="inspector-use"
      disabled={!sets}
      data-tip={
        sets
          ? undefined
          : inputsDiffer(doc, id, made)
            ? '输入不同，需在画布上调整'
            : snippetDifference(doc, id, made)
              ? '参数相同，差异在提示词片段'
              : '已是这张的参数'
      }
      onClick={() => {
        used()
        void act.takeBack(store, id, patch, cast)
      }}
    >
      <Copy />
      用这张的参数
    </button>
  )
}

/**
 * Several cards, the pictures among them `ids`: the fields of their recipes set most often to all of them at once, and
 * the run button of them all. The rest is set on each one's card.
 */
function PicturesInspector({ store, ids, label, deselect, actions }: Props & { ids: string[]; label: string }) {
  const doc = useStore(store, (s) => s.doc)
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const mayRun = useStore(store, (s) => holds(s, 'run'))
  const recipes = ids.flatMap((id) => {
    const recipe = readImage(doc.nodes[id])?.recipe
    return recipe && !recipe.creation?.studio ? [{ id, recipe }] : []
  })
  const [first] = recipes
  const runnable = first || ids.some((id) => readImage(doc.nodes[id])?.recipe?.creation?.studio)
  return (
    <Panel
      store={store}
      icon={<Picture />}
      name={label}
      deselect={deselect}
      foot={mayRun && runnable && <RunAll store={store} ids={ids} actions={actions} />}
    >
      {first && <SharedFields store={store} first={first.recipe} recipes={recipes} locked={!mayEdit} />}
    </Panel>
  )
}

/** What a field of several pictures says when they differ in it. */
const MIXED = '混合'

/**
 * 模型, 运行于, 档位, 比例 and 张数 of the pictures with `recipes`, `first` the first of them: a field says 混合 where they
 * differ, and setting it sets it on every one, fitted to each one's model, as one undo step. 模型 is there while they
 * make the same kind of thing, which the models listed must make; 运行于 and 档位 only while they share one model, as
 * where a model runs and its tiers are the model's own.
 */
function SharedFields({
  store,
  first,
  recipes,
  locked,
}: {
  store: Store
  first: Recipe
  recipes: { id: string; recipe: Recipe }[]
  locked: boolean
}) {
  const doc = useStore(store, (s) => s.doc)
  const backend = useStore(store, (s) => s.backend)
  const library = useStore(store, (s) => s.models.models)
  const gpu = useStore(store, (s) => s.gpu)
  const same = (of: (r: Recipe) => unknown) => recipes.every(({ recipe }) => JSON.stringify(of(recipe)) === JSON.stringify(of(first)))
  const shared = same((r) => r.model)
  const model = shared ? backend.models.find((m) => m.id === first.model) : undefined
  const set = (patch: Partial<Recipe>) =>
    act.setRecipes(
      store,
      recipes.map(({ id, recipe }) => ({ id, recipe: fitChange(recipe, patch, backend) })),
    )
  const [tiered, sized, counted] = [same((r) => r.tier), same((r) => [r.width, r.height]), same((r) => r.count)]
  // Pictures beside videos are counted by neither 张 nor 段: the number alone says how many each makes.
  const outputs = new Set(recipes.map(({ recipe }) => recipe.output))
  const unit = outputs.size > 1 ? '' : outputs.has('video') ? ' 段' : ' 张'
  // A model picked must take every role any of them is fed in.
  const roleSet = new Set<Socket>()
  for (const { id } of recipes) {
    for (const { role } of inputEdges(doc, id)) roleSet.add(role as Socket)
    if (promptSource(doc, id)) roleSet.add(PROMPT)
  }
  const roles = [...roleSet]
  const toEngine = (close: () => void) => (plugin: string) => {
    close()
    jump(store, placeAt('engine', plugin))
  }
  return (
    <>
      {same((r) => r.output) && (
        <Section store={store} name="模型设置" locked={locked}>
          <Field label="模型">
            <Chip label={<Value icon={<Models />}>{shared ? modelTitle(backend, library, first) : MIXED}</Value>} title="模型" wide>
              {(close) => (
                <ModelMenu
                  store={store}
                  doc={doc}
                  info={backend}
                  library={library}
                  gpu={gpu}
                  listed={recipeRows(backend, first, roles)}
                  // Mixed, none of their models is the one picked.
                  picked={shared ? first.model : ''}
                  tier={first.tier}
                  pick={(model) => set({ model })}
                  close={close}
                  onKeys={toEngine(close)}
                />
              )}
            </Chip>
          </Field>
          {shared && placesOf(backend, first.model).length > 0 && (
            <Field label="运行于">
              <PlaceChip store={store} recipe={first} />
            </Field>
          )}
          {model && (model.tiers.length > 1 || recipes.some(({ recipe }) => lacksTier(model, recipe.tier))) && (
            <Field label="质量">
              <TierChip model={model} recipe={first} mixed={tiered ? undefined : MIXED} set={set} />
            </Field>
          )}
        </Section>
      )}
      <Section store={store} name="输出" locked={locked}>
        <Field label="比例">
          <Chip label={sized ? shapeOf(first.width, first.height) : MIXED} title={sized ? `尺寸 ${first.width} × ${first.height}` : '尺寸'}>
            {(close) => <SizeItems model={model} recipe={first} mixed={!sized} set={set} close={close} />}
          </Chip>
        </Field>
        <Field label="数量">
          <Chip label={counted ? `${first.count}${unit}` : MIXED} title="数量">
            {(close) => <CountItems recipe={first} mixed={!counted} set={set} close={close} />}
          </Chip>
        </Field>
      </Section>
    </>
  )
}

/** A frame: its name, how many pictures it holds, and 全部生成; the toolbar's ⋯ has what plugins place in `frame.bar`. */
function FrameInspector({ store, frame, deselect, actions }: Props & { frame: Extract<Inspected, { kind: 'frame' }> }) {
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const mayRun = useStore(store, (s) => holds(s, 'run'))
  return (
    <Panel
      store={store}
      icon={<Frame />}
      name={<Rename name={frame.name} mayEdit={mayEdit} rename={(name) => act.setFrame(store, frame.id, { name })} />}
      mark={<CountBadge count={frame.members.length} />}
      deselect={deselect}
      foot={mayRun && frame.members.length > 0 && <RunAll store={store} ids={frame.members} actions={actions} />}
    />
  )
}
