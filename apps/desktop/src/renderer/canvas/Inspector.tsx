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
import type { ColabStatus } from '@picreation/kernel/shared/calls/colab'
import {
  fitChange,
  freshness,
  currentInputs,
  inputEdges,
  inputSlot,
  isPictureAsset,
  isStale,
  modelInputs,
  money,
  offersFor,
  olderMade,
  placesOf,
  PROMPT,
  promptSource,
  runRecipe,
  shownAsset,
  readImage,
  roleName,
  stepChain,
  stillOf,
  takes,
  type ImageParams,
  type Recipe,
  type Result,
  type Socket,
  type Taken,
} from '@picreation/kernel/shared/image'
import type { Cell } from '@picreation/kernel/shared/sweep'
import { readText } from '@picreation/kernel/shared/text'
import { currentValues, fieldPatch, fieldsProblem, listedModel, type FieldValue } from '@picreation/kernel/shared/modelFields'
import { recipeTriggers } from '@picreation/kernel/shared/triggers'
import * as act from '../actions'
import { api } from '../bridge'
import type { ModelPick } from '../actions'
import { ChevronDown, Clock, Close, Copy, Film, Frame, Models, Pencil, Pick, Picture, Plugin, Text as TextGlyph, Unlink } from '../icons'
import { bestTier, lacksTier, modelTitle, toTier, vaeName } from '../labels'
import { jump, placeAt } from '../places/places'
import { useEditSteps, useKeyOf } from '../registry'
import { holds, useStore, type Store } from '../store'
import { Switch } from '../ui/inputs'
import { CountBadge, Stat } from '../ui/labels'
import {
  BusyRun,
  choosePlace,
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
import {
  asRun,
  differences,
  diffLine,
  inputsDiffer,
  recipeFieldOf,
  resultDifferences,
  settingsPatch,
  snippetDifference,
} from './differences'
import { StepInspector, StepList } from './EditLayer'
import { useFailure, useRunStep } from './hooks/useCheck'
import type { FocusCard } from './focus'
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

/**
 * What the inspector shows: the one picture selected, several pictures, the one frame selected with its pictures, an
 * input or older result chosen in a picture's focus view, or an edit step of a picture, chosen in its focus view or
 * while it is edited. A plugin's card in the focus view shows itself.
 */
export type Inspected =
  | { kind: 'picture'; id: string }
  /** Several cards selected, the pictures among them `ids`; `label` counts them all, texts too (「已选 3 项」). */
  | { kind: 'pictures'; ids: string[]; label: string }
  | { kind: 'frame'; id: string; name: string; members: string[] }
  | { kind: 'focus'; id: string; card: Extract<FocusCard, { kind: 'input' | 'text' | 'result' }> }
  | { kind: 'step'; id: string; step: string }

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
  sweep(id: string, cells: Cell[], title: string): void
  /**
   * The header's × (取消选择). Without it the panel has no ×: in the editor the × could only fold the panel, which its
   * fold control already does, and two controls for one thing read as two different things.
   */
  deselect?(): void
  /** The picture is open in its focus view, whose picture holds its run button (FocusScene.tsx). */
  focused?: boolean
  /** Opens the picture in the editor at its step `step`; from a focus view, flattening it. */
  editStep?(step: string): void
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
  // The panel stays as the selection changes, so it slides in once; what it holds is new for each selection, a card of
  // a focus view or a step too, so each opens at its top, not where the last one was scrolled to.
  return (
    <aside className="inspector" aria-label="参数面板">
      {inspected.kind === 'picture' ? (
        <PictureInspector key={inspected.id} {...props} id={inspected.id} />
      ) : inspected.kind === 'pictures' ? (
        <PicturesInspector key={inspected.ids.join(' ')} {...props} ids={inspected.ids} label={inspected.label} />
      ) : inspected.kind === 'focus' ? (
        <FocusInspector
          key={`${inspected.id} ${inspected.card.kind === 'result' ? inspected.card.index : inspected.card.edge}`}
          {...props}
          id={inspected.id}
          card={inspected.card}
        />
      ) : inspected.kind === 'step' ? (
        <StepSection key={`${inspected.id} ${inspected.step}`} {...props} id={inspected.id} step={inspected.step} />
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
  /** The header's ×, when the panel has one (`Props.deselect`). */
  deselect: (() => void) | undefined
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
        {deselect && (
          <button className="card2d-icon" aria-label="取消选择 Esc" data-tip="取消选择 Esc" onClick={deselect}>
            <Close />
          </button>
        )}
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

function PictureInspector({ store, id, tiers, actions, picks, setPicks, sweep, deselect, editStep, focused }: Props & { id: string }) {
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
  const needing = useNeeding(store, [id], !(tier === 'full' || focused))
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
  const video = (recipe?.output ?? p.results[p.current]?.kind) === 'video'
  const made = p.results[p.current]?.made?.provenance
  // The card holds the run button only in full, and the picture in its focus view; elsewhere the inspector does, so the
  // selection keeps exactly one. The foot says what a run takes and lacks either way.
  const foot =
    recipe &&
    mayRun &&
    (tier === 'full' || focused ? (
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
      icon={video ? <Film /> : <Picture />}
      name={<Rename name={p.name} mayEdit={mayEdit} rename={(name) => void act.rename(id, name)} />}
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
            {...(mayRun ? { onFix: (i: number) => actions.fix(id, i) } : {})}
          />
        </Section>
      )}
      {recipe?.output === 'image' && <ColabRun key={id} store={store} id={id} run={run} />}
      {p.results.length > 0 && (
        <Section store={store} name="结果">
          <ResultsStrip store={store} id={id} p={p} mayEdit={mayEdit} review={() => actions.review(id)} />
          <MadeStats store={store} made={p.results[p.current]?.made} seed />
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
          others={others}
          setOthers={(also) => setPicks(id, also)}
          choosing={choosing}
          sweeping={[sweeping, (on) => store.set({ sweeping: on ? id : null })]}
          go={mayRun ? go : undefined}
          sweep={(cells, title) => sweep(id, cells, title)}
          locked={!mayEdit}
        />
      )}
      {(p.results.length > 0 || p.steps.length > 0) && (
        <Section store={store} name="编辑步骤" locked={!mayEdit}>
          <StepList store={store} id={id} open={editStep} />
        </Section>
      )}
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
  const [colab, setColab] = useState<ColabStatus | null>(null)
  const [asset, setAsset] = useState<string | null>(null)
  const [preview, setPreview] = useState<{ id: string; asset: string; prompt: string; seed: number } | null>(null)
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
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
  const refresh = () => api.colabStatus(false).then(setColab, () => setColab(null))
  const active = run?.state === 'running' || run?.state === 'queued' ? run.lane?.id === 'machine:colab' : false
  const wasColab = useRef(false)
  useEffect(() => {
    if (!localOwner) return
    void refresh()
  }, [localOwner])
  useEffect(() => {
    if (localOwner && wasColab.current && !active) void refresh()
    wasColab.current = active
  }, [active, localOwner])
  if (!localOwner) return null
  const request = () => {
    if (!asset) return
    setSending(true)
    setError(null)
    void api
      .colabPreview(id, asset)
      .then(
        (next) => setPreview(next),
        (reason: unknown) => setError(act.reason(reason)),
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
          setError(act.reason(reason))
        },
      )
      .finally(() => setSending(false))
  }
  const release = (pending: string) => {
    setSending(true)
    setError(null)
    void api
      .colabRelease(pending)
      .then(setColab, (reason: unknown) => setError(act.reason(reason)))
      .finally(() => setSending(false))
  }
  const available = colab?.available && colab.added && !colab.busy && colab.pending.length === 0
  if (!active && !preview && !colab?.added && !colab?.pending.length) return null
  return (
    <Section store={store} name="Google Colab">
      {active && run ? (
        <div className="inspector-stats">
          <Stat label={run.state === 'queued' ? '排队中' : '生成中'}>
            {run.state === 'running' ? `${Math.round(run.progress * 100)}%` : '等待中'}
          </Stat>
          {run.state === 'running' && run.phase && <Stat label="状态">{run.phase}</Stat>}
          <button className="link" onClick={() => act.stopRun(store, id)}>
            取消
          </button>
        </div>
      ) : preview ? (
        <div className="machine-part">
          <img className="result-thumb" src={thumbUrl(preview.asset)} alt="底图预览" />
          <div className="inspector-stats">
            <Stat label="模型">Hugging Face · Stable Diffusion 1.5</Stat>
            <Stat label="算力">T4 · 512 × 512</Stat>
            <Stat label="底图">1 张</Stat>
          </div>
          <Stat label="提示词">{preview.prompt}</Stat>
          <div className="inspector-stats">
            <Stat label="种子" mono>
              {preview.seed}
            </Stat>
            <Stat label="采样">DPM++ 2M · 20 步 · 强度 0.6 · CFG 7.5</Stat>
          </div>
          <p className="quiet">确认后申请 T4，可能消耗计算单元。</p>
          <div className="machine-remove">
            <button className="link" disabled={sending} onClick={() => setPreview(null)}>
              返回
            </button>
            <button className="pill primary" disabled={sending} onClick={generate}>
              确认并生成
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
          {error && <p className="engine-problem bad">{error}</p>}
          {colab?.pending.map((pending) => (
            <div className="machine-remove" key={pending}>
              <p>上次任务的 GPU 释放未确认。</p>
              <button className="link" disabled={sending} onClick={() => release(pending)}>
                释放 GPU
              </button>
            </div>
          ))}
          <button className="link" disabled={!asset || !available || sending} onClick={request}>
            {error ? '重试' : '用 Google Colab 生成'}
          </button>
          {!available && !colab?.pending.length && <p className="quiet">请先在「远程机器」添加 Colab，或等待当前任务结束。</p>}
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
 * description does, on a page that may run.
 */
function RecipeSections({
  store,
  id,
  recipe,
  lastSeed,
  bodies,
  vae,
  lackedVae,
  others,
  setOthers,
  choosing,
  sweeping,
  go,
  sweep,
  locked,
}: {
  store: Store
  id: string
  recipe: Recipe
  lastSeed: number | undefined
  bodies: ReactNode[]
  vae: ReactNode
  lackedVae: boolean
  others: ModelPick[]
  setOthers(others: ModelPick[]): void
  choosing: readonly [boolean, (open: boolean) => void]
  sweeping: readonly [boolean, (on: boolean) => void]
  go: (() => void) | undefined
  sweep(cells: Cell[], title: string): void
  locked: boolean
}) {
  const doc = useStore(store, (s) => s.doc)
  const backend = useStore(store, (s) => s.backend)
  const envs = useStore(store, (s) => s.envs)
  const library = useStore(store, (s) => s.models.models)
  const { entries } = useStore(store, (s) => s.contributions)
  const plugins = useStore(store, (s) => s.plugins.plugins)
  // The model chooser, open while a port the model cannot take asks for another model (chooseModel).
  const modelChosen = useStore(store, (s) => s.choosingModel === id)
  const choosingModel = [modelChosen, (open: boolean) => store.set({ choosingModel: open ? id : null })] as const
  const set = (patch: Partial<Recipe>) => void act.setRecipe(store, id, patch)
  const fit = (patch: Partial<Recipe>) => set(fitChange(recipe, patch, backend))
  // A run refused for a model picked in 对比 flashes 对比, whose menu marks the model.
  const refused = useRefusedPick(store, id, others)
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
  const setField = (id: string, value: FieldValue) => {
    const field = fields?.fields.find((f) => f.id === id)
    if (fields && field) set(fieldPatch(recipe, fields.plugin, recipe.model, { id, title: field.field.title }, value))
  }
  const outputs = outputsOf(backend, recipe)
  // A text that feeds the picture's prompt shows by its own, before or after it, or in its place.
  const source = promptSource(doc, id)
  const roles = inputEdges(doc, id).map((e) => e.role)
  const video = recipe.output === 'video'
  const unit = video ? '段' : '张'
  const field = (label: string, chip: ReactNode) => <Field label={label}>{chip}</Field>
  // The form opened from the card's menu or the command is at the panel's foot, out of sight under the sections above it.
  const grid = useRef<HTMLSpanElement>(null)
  const swept = sweeping[0]
  useEffect(() => {
    if (swept) grid.current?.scrollIntoView({ block: 'start' })
  }, [swept])
  const prompted = taken.prompt || !!source
  const lackedLoras = recipe.refs.some((r) => r.kind === 'lora')
  const advanced = useStore(store, (s) => s.preferences.advanced)
  const own = (
    <>
      <PromptField store={store} id={id} recipe={recipe} asked {...(go ? { run: go } : {})} />
      <Triggers
        words={recipeTriggers(offers.loras, library, recipe.loras)}
        prompt={recipe.prompt}
        latestPrompt={() => act.latestPrompt(store, id)}
        setPrompt={(prompt) => set({ prompt })}
      />
    </>
  )
  return (
    <>
      {(prompted || taken.negative) && (
        <Section store={store} name="提示词" locked={locked}>
          {prompted &&
            (source ? (
              <PromptWith
                store={store}
                target={id}
                onMode={locked ? undefined : (mode) => void act.joinText(id, mode)}
                from={source.edge.from.node}
                mode={source.mode}
                prompt={recipe.prompt}
                own={own}
                stacked
                invalid={taken.prompt ? undefined : '当前工作流不接收提示词'}
                {...(locked ? {} : { unlink: () => void act.disconnect(store, source.edge.id) })}
              />
            ) : (
              own
            ))}
          {taken.negative &&
            field(
              '反向提示词',
              <Text
                className="card2d-field"
                value={recipe.negative}
                placeholder="例如：文字、水印"
                onCommit={(negative) => set({ negative })}
              />,
            )}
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
        {field('模型', <ModelChip store={store} edit={act.pictureEdit(store, id)} recipe={recipe} shown={choosingModel} />)}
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
      <Section store={store} name="对比与网格" locked={locked}>
        {field(
          '对比',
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
                roles={source ? [...roles, PROMPT] : roles}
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
          </Chip>,
        )}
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
      {pluginFields(entries, recipe.plugins, plugins).map((group) => (
        <Section key={group.plugin} store={store} name={group.name} icon={<Plugin />} locked={locked}>
          <PluginFieldRows
            group={group}
            set={(key, value) => set({ plugins: { ...recipe.plugins, [group.plugin]: { ...group.values, [key]: value } } })}
          />
        </Section>
      ))}
    </>
  )
}

/**
 * A card chosen in picture `id`'s focus view: an input, with the picture's inputs to set; the text that feeds its
 * prompt, with its name, its words to write, which every picture it feeds adds to its prompt, and the way to take its
 * line away; or an older result, with the whole recipe it was made with, what differs from the current result
 * marked, and the way to make it the current one again or to take its recipe.
 */
function FocusInspector({ store, id, card, deselect }: Props & { id: string; card: Extract<Inspected, { kind: 'focus' }>['card'] }) {
  const node = useStore(store, (s) => s.doc.nodes[id])
  const source = useStore(store, (s) => (card.kind === 'result' ? undefined : s.doc.nodes[card.from]))
  const backend = useStore(store, (s) => s.backend)
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const own = useDetailBodies(store, id)
  const p = useMemo(() => readImage(node), [node])
  if (!p) return null
  if (card.kind === 'text') {
    const text = readText(source)
    return (
      text && (
        <Panel
          store={store}
          icon={<TextGlyph />}
          name={<Rename name={text.name} mayEdit={mayEdit} rename={(name) => void act.rename(card.from, name)} />}
          deselect={deselect}
          foot={
            mayEdit && (
              <button className="chip quiet" onClick={() => void act.disconnect(store, card.edge)}>
                <Unlink />
                断开
              </button>
            )
          }
        >
          <Section store={store} name="提示词片段" locked={!mayEdit}>
            <Text value={text.text} placeholder="写一段提示词" onCommit={(words) => void act.setText(store, card.from, words)} />
          </Section>
        </Panel>
      )
    )
  }
  if (card.kind === 'input') {
    const input = p.recipe && inputSlot(backend, p.recipe.model, modelInputs(backend, p.recipe.model, p.recipe.output), card.role)
    return (
      <Panel
        store={store}
        icon={<Picture />}
        name={`${input?.name ?? roleName[card.role]}：${readImage(source)?.name ?? '未命名'}`}
        deselect={deselect}
      >
        {own && (
          <Section store={store} name="输入" locked={!mayEdit}>
            {own.bodies[4]}
          </Section>
        )}
      </Panel>
    )
  }
  const r = p.results[card.index]
  if (!r) return null
  const { made } = r
  const still = stillOf(r)
  return (
    <Panel
      store={store}
      icon={<Clock />}
      name={`历史：第 ${card.index + 1} ${r.kind === 'video' ? '段' : '张'}`}
      deselect={deselect}
      foot={
        mayEdit && (
          <>
            <button className="inspector-use primary" onClick={() => void act.setCurrent(id, card.index)}>
              <Pick />
              设为当前
            </button>
            {made && <UseSettings store={store} id={id} made={made} />}
          </>
        )
      }
    >
      <Section store={store} name="结果">
        {still && <img className="inspector-still" src={thumbUrl(still, 512)} alt="" draggable={false} />}
        <MadeStats store={store} made={made} />
      </Section>
      {made && <MadeWith store={store} id={id} p={p} result={r} />}
    </Panel>
  )
}

/**
 * How a result was made, each a label over its value: its seed when `seed` is set and it has one, how long it took and
 * what it cost, in the words of a run's estimate (`Estimate`); or that it was imported. A history card leaves the seed
 * to its 生成参数, which marks it when it differs. Under them, what it did not follow of its request.
 */
function MadeStats({ store, made, seed = false }: { store: Store; made: Result['made']; seed?: boolean }) {
  const backend = useStore(store, (s) => s.backend)
  return (
    <>
      <div className="inspector-stats">
        {made ? (
          <>
            {seed && made.seed !== undefined && (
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
function madeFree(info: BackendInfo, made: NonNullable<Result['made']>): boolean {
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
 * differently marked, with its value then and now on hover. By default against the current result, as a history card of
 * the focus view is; against the picture's own recipe `own` for the older result it shows, as 用这张的参数 (`children`)
 * sets it (`resultDifferences`): with the seed as set, random or fixed, the picture's own prompt, and the prompt marked
 * as the text's where only the words of a text that feeds it make it differ. Only the settings its model took show and
 * are marked, as the recipe's sections show only those its model takes: a workflow takes only what it maps.
 */
function MadeWith({
  store,
  id,
  p,
  result,
  own,
  name = '生成参数',
  children,
}: {
  store: Store
  id: string
  p: ImageParams
  result: Result
  own?: Recipe
  name?: string
  children?: ReactNode
}) {
  const doc = useStore(store, (s) => s.doc)
  const backend = useStore(store, (s) => s.backend)
  const library = useStore(store, (s) => s.models.models)
  const { entries } = useStore(store, (s) => s.contributions)
  const made = result.made
  if (!made) return null
  const { recipe } = made
  const nodeName = (n: string) => readImage(doc.nodes[n])?.name ?? '未命名'
  const now = own ? asRun(doc, id, own) : p.results[p.current]
  // Either result may have recorded the name of a VAE neither its backend nor the library knows any longer.
  const recorded = [...(made.provenance?.models ?? []), ...(now?.made?.provenance?.models ?? [])]
  const vaeOf = (r: Recipe) => vaeName(offersFor(backend, r.model), library, recorded, r.vae)
  // Only those its model took, as its recipe's fields show them: a cloud platform's result was made with no sampler.
  const taken = takes(backend, recipe)
  const took = (field: string) => {
    const as = TAKEN_AS[field]
    if (as) return taken[as]
    // A value set for another model's own field is that model's (`currentValues`); a plugin's field goes with any model.
    const [, plugin, key] = /^plugins (\S+) (.+)$/.exec(field) ?? []
    if (plugin === undefined || key === undefined) return true
    const of = recipe.modelFields?.[plugin]?.[key]?.model ?? now?.made?.recipe.modelFields?.[plugin]?.[key]?.model
    return of === undefined || of === recipe.model
  }
  const names = {
    model: (r: Recipe) => modelTitle(backend, library, r),
    vae: vaeOf,
    node: nodeName,
    field: recipeFieldOf(backend.models, entries),
  }
  const diffs = (own ? resultDifferences(doc, id, result, own, names) : differences(result, now, names)).filter((d) => took(d.field))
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
    <Section store={store} name={name}>
      <div className="inspector-recipe">
        {taken.prompt && row('prompt', '提示词', ['prompt'], recipe.prompt || '无', true)}
        {row('model', '模型', ['model'], modelTitle(backend, library, recipe), true)}
        {row('at', '运行于', [], at ? placeName(backend, at).name : '未记录')}
        {taken.size && row('size', '尺寸', ['size'], `${recipe.width} × ${recipe.height}`)}
        {/* A platform that draws its own seed tells none: a number here would not make the picture again. As set, the
            seed drawn is the 结果 section's. */}
        {taken.seed &&
          (own
            ? row('seed', '种子', ['seed'], recipe.seed ?? '随机')
            : made.seed !== undefined && row('seed', '种子', ['seed'], made.seed))}
        {used.map((f) => row(f, samplingName[f], [f], f === 'vae' ? vaeOf(recipe) : recipe[f]))}
        {made.inputs.map((i) => row(`input ${i.node} ${i.role}`, roleName[i.role], [`input ${i.node}`], nodeName(i.node)))}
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
function OlderSettings({ store, id, p, recipe, mayEdit }: { store: Store; id: string; p: ImageParams; recipe: Recipe; mayEdit: boolean }) {
  const doc = useStore(store, (s) => s.doc)
  const [restored, setRestored] = useState(false)
  const result = p.results[p.current]
  const made = result?.made
  if (!result || !made || !(restored || olderMade(doc, id))) return null
  return (
    <MadeWith store={store} id={id} p={p} result={result} own={recipe} name="这张的参数">
      {mayEdit && <UseSettings store={store} id={id} made={made} used={() => setRestored(true)} />}
    </MadeWith>
  )
}

/**
 * 用这张的参数: gives picture `id` back the recipe result `made` of it was made with, in one undo step, setting only what
 * differs (`settingsPatch`), and greyed once nothing it would set differs, as when only an input or a text's words do,
 * which its tip names.
 */
function UseSettings({ store, id, made, used }: { store: Store; id: string; made: NonNullable<Result['made']>; used?: () => void }) {
  const doc = useStore(store, (s) => s.doc)
  const patch = settingsPatch(doc, id, made)
  const sets = Object.keys(patch).length > 0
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
        used?.()
        void act.setRecipe(store, id, patch)
      }}
    >
      <Copy />
      用这张的参数
    </button>
  )
}

/**
 * Edit step `step` of picture `id`: its settings, the way to turn it on or off, and, in a focus view, to edit it, which
 * flattens the view into the editor.
 */
function StepSection({ store, id, step, deselect, editStep }: Props & { id: string; step: string }) {
  const node = useStore(store, (s) => s.doc.nodes[id])
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const kinds = useEditSteps(store)
  const p = useMemo(() => readImage(node), [node])
  const link = p && stepChain(p).find((l) => l.step.id === step)
  if (!p || !link) return null
  const on = link.step.on
  return (
    <Panel store={store} icon={<Pencil />} name={kinds.get(link.step.kind)?.data.name ?? link.step.kind} deselect={deselect}>
      <Section store={store} name="编辑步骤" locked={!mayEdit}>
        <Field label="启用">
          <Switch
            checked={on}
            label="启用这一步"
            onChange={(checked) =>
              void act.setSteps(
                store,
                id,
                p.steps.map((s) => (s.id === step ? { ...s, on: checked } : s)),
              )
            }
          />
        </Field>
        {editStep && (
          <button className="chip" onClick={() => editStep(step)}>
            编辑这一步
          </button>
        )}
        <StepInspector store={store} id={id} step={step} />
      </Section>
    </Panel>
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
    return recipe ? [{ id, recipe }] : []
  })
  const [first] = recipes
  return (
    <Panel
      store={store}
      icon={<Picture />}
      name={label}
      deselect={deselect}
      foot={mayRun && first && <RunAll store={store} ids={ids} actions={actions} />}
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
    void act.setRecipes(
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
      name={<Rename name={frame.name} mayEdit={mayEdit} rename={(name) => void act.setFrame(frame.id, { name })} />}
      mark={<CountBadge count={frame.members.length} />}
      deselect={deselect}
      foot={mayRun && frame.members.length > 0 && <RunAll store={store} ids={frame.members} actions={actions} />}
    />
  )
}
