/**
 * The recipe bar under the selected picture: what most runs need, without opening anything. The description is edited
 * in place; whether it makes a picture or a video, model, size, a video's length and frame rate, count, seed and what
 * must not appear are chips, each offering only what the model takes; the run button is always at the right, with what
 * a run would cost when the backend says. A picture not made yet (a draft) gets the same bar under an empty frame.
 * Details that are rarely touched live in the picture's depth layers instead. A page whose token may not edit sees the
 * recipe without being able to change it, and one that may not run gets no run button.
 */
import type { ProjectDocument } from '@picreation/core'
import type { ModelEntry, ModelRef } from '@picreation/plugin-api'
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { assetUrl, thumbUrl, type BackendInfo, type RunState } from '@picreation/kernel/shared/api'
import {
  canMake,
  currentResult,
  fitRecipe,
  freshness,
  inputEdges,
  isStale,
  modelBlocker,
  money,
  offersFor,
  readImage,
  roleName,
  runnableModels,
  shownResult,
  stillOf,
  sumCosts,
  type Freshness,
  type Recipe,
  type Role,
} from '@picreation/kernel/shared/image'
import { autoV2 } from '@picreation/kernel/shared/models'
import { readiness, type Need, type Readiness } from '@picreation/kernel/shared/readiness'
import type { Cell } from '@picreation/kernel/shared/sweep'
import { addTriggers, dropTriggers, hasTrigger, recipeTriggers } from '@picreation/kernel/shared/triggers'
import * as act from '../actions'
import { api } from '../bridge'
import { Consent, PLUGIN_STATE } from '../chrome/settings/Plugins'
import { CancelButton, Heart, IconButton, Import, Layers, RunButton, Stack, Variant } from '../icons'
import { costText, modelName, modelTags, needsText, priceText } from '../labels'
import { useNarrow } from '../narrow'
import { placeAt } from '../places/places'
import { useKeyOf } from '../registry'
import { shell } from '../shell'
import { holds, useStore, type Store } from '../store'
import { Chip, MenuItem, NumberField, Text } from './controls'
import { useCheck, type ModelCheck } from './hooks/useCheck'
import { useCardContent, useDetailLayers, useSummaries } from './Layers'
import { CatalogInstall } from './MissingNode'
import { RunStatus } from './RunStatus'
import { SweepFields } from './SweepFields'

const SIZES = [
  { label: '1:1', width: 1024, height: 1024 },
  { label: '4:3', width: 1024, height: 768 },
  { label: '3:4', width: 768, height: 1024 },
  { label: '16:9', width: 1344, height: 768 },
  { label: '9:16', width: 768, height: 1344 },
]

/** Lengths and frame rates offered for a video model that does not say which it takes. */
const DURATIONS = [3, 5, 8, 10]
const FRAME_RATES = [12, 24, 30]

const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a)
/** A size's shape, e.g. 16:9. */
const shapeOf = (width: number, height: number) => `${width / gcd(width, height)}:${height / gcd(width, height)}`

/** What a run can make, as the chip names it. */
const OUTPUTS = [
  { output: 'image', name: '图片' },
  { output: 'video', name: '视频' },
] as const

/** Results the bar shows as thumbnails; older ones are still in the picture's stack. */
const SHOWN = 8

interface InputChip {
  key: string
  role: Role
  name: string
  asset: string | null
  remove(): void
}

interface BarProps {
  /** For the links in the status to the settings it names. */
  store: Store
  recipe: Recipe
  /** The project, whose results tell how fast each model in the model menu has run. */
  doc: ProjectDocument
  /** Below everything else: the picture's details, when they are shown in the bar rather than in 3D. */
  details?: ReactNode
  backend: BackendInfo
  /** The model library, whose cards hold the trigger words of the recipe's LoRAs. */
  library: ModelEntry[]
  set(patch: Partial<Recipe>): void
  /**
   * The description as last written, which can be newer than `recipe.prompt` while a change is on its way, so a trigger
   * chip clicked straight after typing builds on the typing.
   */
  latestPrompt(): string
  /** The other models the recipe is made with too, as `othersOf` keeps them. */
  others: act.ModelPick[]
  setOthers(others: act.ModelPick[]): void
  /** Enter in the description: `prompt` is what is written, already sent with `set`. */
  submit(prompt: string): void
  autoFocus?: boolean
  onEscape?(): void
  head: ReactNode
  inputs: InputChip[]
  results?: ReactNode
  status: { text: string; bad: boolean } | null
  /** The picture's run, whose memory and fixes show beside the status; `onFix` makes one, for a page that may run. */
  run?: RunState
  onFix?: (index: number) => void
  actions: ReactNode
  lastSeed?: number
  /** Opens a plugin's settings, to fill in what its backend needs. */
  onKeys(plugin: string): void
  /** The 扫描 chip, for a picture on the canvas, and its fields, shown under the chips while it is on. */
  sweep?: { on: boolean; toggle(): void; fields: ReactNode }
  /** For a page that may not edit: the recipe shows, and nothing in it can be changed. */
  readOnly?: boolean
}

/**
 * The other models picked to make the recipe with too: those that can make what it makes and take its inputs in
 * `roles`, other than its own.
 */
export const othersOf = (
  also: act.ModelPick[] | undefined,
  recipe: Recipe,
  backend: BackendInfo,
  roles: readonly Role[],
): act.ModelPick[] =>
  (also ?? []).filter(
    (a) =>
      !(a.model === recipe.model && a.tier === recipe.tier) &&
      backend.models.some((m) => m.id === a.model && m.tiers.includes(a.tier) && canMake(backend, m.id, recipe.output)) &&
      !modelBlocker(backend, a.model, roles),
  )

/**
 * The models a recipe can use, grouped by the backend that runs them when there are several: each model its tags
 * (本机 or 云端, about how long a run takes, what it can do, and LoRA 不适用 when picking it would drop the recipe's
 * LoRAs) and its price per run when it has one, and a backend still missing a credential links to where it is filled
 * in. Its models can still be picked; a run then says what is missing. A model that cannot take the inputs in `roles`
 * cannot be picked or added, and says why; tags never hide or disable one. Beside each model but the recipe's own, a
 * toggle adds it to the run: the recipe is then made with each model added too, each into a picture of its own.
 */
function ModelMenu({
  doc,
  backend,
  recipe,
  roles,
  also,
  pick,
  toggle,
  onKeys,
}: {
  doc: ProjectDocument
  backend: BackendInfo
  recipe: Recipe
  roles: Role[]
  also: act.ModelPick[]
  pick(model: string, tier: string): void
  toggle(pick: act.ModelPick): void
  onKeys(plugin: string): void
}) {
  const models = backend.models.filter((m) => canMake(backend, m.id, recipe.output))
  const groups = [...new Set(models.map((m) => m.backend))].map((id) => ({
    b: backend.backends.find((b) => b.id === id),
    models: models.filter((m) => m.backend === id),
  }))
  const results = Object.values(doc.nodes).flatMap((node) => readImage(node)?.results ?? [])
  return groups.map(({ b, models }) => (
    <div key={b?.id ?? ''} className="menu-group">
      {groups.length > 1 && b && (
        <div className="menu-head">
          <span>{b.name}</span>
          {b.missing && (
            <button className="link" onClick={() => onKeys(b.plugin)}>
              {needsText(b.missing)}
            </button>
          )}
        </div>
      )}
      {models.flatMap((m) => {
        const blocker = modelBlocker(backend, m.id, roles)
        // The same fitting a pick does, so the tag says exactly when picking this model drops a LoRA.
        const drops = fitRecipe({ ...recipe, model: m.id }, backend).loras.length < recipe.loras.length
        const tags = modelTags(m, backend.backends, results)
        return m.tiers.map((tier) => {
          const price = m.prices?.find((p) => p.tier === tier)
          const name = modelName(backend, m.id, tier)
          const own = m.id === recipe.model && tier === recipe.tier
          const added = also.some((a) => a.model === m.id && a.tier === tier)
          return (
            <div key={`${m.id}/${tier}`} className="menu-row">
              <MenuItem picked={own} disabled={!!blocker} title={blocker ?? undefined} onPick={() => pick(m.id, tier)}>
                <span className="model-name">
                  {name}
                  {tags.map((t) => (
                    <span key={t} className="tag">
                      {t}
                    </span>
                  ))}
                  {drops && <span className="tag warn">LoRA 不适用</span>}
                </span>
                {blocker ? (
                  <span className="quiet-inline">{blocker}</span>
                ) : (
                  price && <span className="quiet-inline">{priceText(price)}</span>
                )}
              </MenuItem>
              {own ? (
                <span className="menu-also" />
              ) : (
                <button
                  className="menu-also"
                  role="menuitemcheckbox"
                  aria-checked={added}
                  aria-label={`同时用 ${name} 生成`}
                  title={blocker ?? '同时用这个模型生成一张，生成后并排对比'}
                  disabled={!!blocker}
                  onClick={() => toggle({ model: m.id, tier })}
                >
                  {added ? '✓' : '+'}
                </button>
              )}
            </div>
          )
        })
      })}
    </div>
  ))
}

function Bar({
  store,
  recipe,
  doc,
  details,
  backend,
  library,
  set,
  latestPrompt,
  others,
  setOthers,
  submit,
  autoFocus,
  onEscape,
  head,
  inputs,
  results,
  status,
  run,
  onFix,
  actions,
  lastSeed,
  onKeys,
  sweep,
  readOnly = false,
}: BarProps) {
  const [negative, setNegative] = useState(false)
  const model = backend.models.find((m) => m.id === recipe.model)
  const limits = model?.limits
  const sizes = limits?.sizes?.map((s) => ({ label: shapeOf(s.width, s.height), ...s })) ?? SIZES
  const size = sizes.find((s) => s.width === recipe.width && s.height === recipe.height)
  // What the backend's models can make, and what the recipe makes now, so a video can be turned back into a picture
  // on a backend that makes no videos.
  const outputs = OUTPUTS.filter(({ output }) => output === recipe.output || backend.models.some((m) => canMake(backend, m.id, output)))
  const video = recipe.output === 'video'
  /** A change that may take the recipe outside what its model does, brought back within it. */
  const fit = (patch: Partial<Recipe>) => set(fitRecipe({ ...recipe, ...patch }, backend))
  const triggers = recipeTriggers(offersFor(backend, recipe.model).loras, library, recipe.loras)
  const setPrompt = (value: string) => set({ prompt: value })
  return (
    <div className="bar">
      <div className="bar-head">{head}</div>
      {results}
      {/* One switch for every field, so none is left that a page that may not edit could change. */}
      <fieldset className="bar-fields" disabled={readOnly}>
        {inputs.length > 0 && (
          <div className="bar-inputs">
            {inputs.map((i) => (
              <span key={i.key} className="input-chip">
                {i.asset ? <img src={thumbUrl(i.asset)} alt="" /> : <span className="thumb-empty" />}
                {roleName[i.role]} · {i.name}
                <button aria-label={`断开「${i.name}」`} title="断开" onClick={i.remove}>
                  ×
                </button>
              </span>
            ))}
          </div>
        )}
        <Text
          className="prompt"
          value={recipe.prompt}
          placeholder="描述这张图，回车生成"
          autoFocus={autoFocus}
          onCommit={setPrompt}
          onSubmit={submit}
          onEscape={onEscape}
        />
        {triggers.length > 0 && (
          <div className="triggers">
            <span>触发词</span>
            {triggers.map((word) =>
              hasTrigger(recipe.prompt, word) ? (
                <span key={word} className="trigger">
                  {word}
                  <button
                    aria-label={`从描述里去掉「${word}」`}
                    title="从描述里去掉"
                    onClick={() => setPrompt(dropTriggers(latestPrompt(), [word]))}
                  >
                    ×
                  </button>
                </span>
              ) : (
                <button
                  key={word}
                  className="trigger missing"
                  title="加回描述"
                  onClick={() => setPrompt(addTriggers(latestPrompt(), [word]))}
                >
                  + {word}
                </button>
              ),
            )}
          </div>
        )}
        {(negative || recipe.negative) && (
          <label className="negative">
            <span>不要出现</span>
            <Text
              value={recipe.negative}
              placeholder="比如：文字、水印"
              autoFocus={negative && !recipe.negative}
              onCommit={(v) => set({ negative: v })}
            />
          </label>
        )}
        <div className="chips">
          {outputs.length > 1 && (
            <Chip label={OUTPUTS.find((o) => o.output === recipe.output)?.name ?? recipe.output} title="生成图片还是视频">
              {(close) =>
                outputs.map(({ output, name }) => (
                  <MenuItem
                    key={output}
                    picked={output === recipe.output}
                    onPick={() => {
                      if (output !== recipe.output) fit({ output })
                      close()
                    }}
                  >
                    {name}
                  </MenuItem>
                ))
              }
            </Chip>
          )}
          <Chip label={`${modelName(backend, recipe.model, recipe.tier)}${others.length ? ` +${others.length}` : ''}`} title="模型和档位">
            {(close) => (
              <ModelMenu
                doc={doc}
                backend={backend}
                recipe={recipe}
                roles={inputs.map((i) => i.role)}
                also={others}
                pick={(m, tier) => {
                  fit({ model: m, tier })
                  close()
                }}
                toggle={(pick) =>
                  setOthers(
                    others.some((o) => o.model === pick.model && o.tier === pick.tier)
                      ? others.filter((o) => o.model !== pick.model || o.tier !== pick.tier)
                      : [...others, pick],
                  )
                }
                onKeys={(plugin) => {
                  close()
                  onKeys(plugin)
                }}
              />
            )}
          </Chip>
          <Chip label={size ? size.label : `${recipe.width}×${recipe.height}`} title={`尺寸 ${recipe.width}×${recipe.height}`}>
            {(close) =>
              sizes.map((s) => (
                <MenuItem
                  key={s.label}
                  picked={s === size}
                  onPick={() => {
                    set({ width: s.width, height: s.height })
                    close()
                  }}
                >
                  {s.label}
                  <span className="quiet-inline">
                    {s.width}×{s.height}
                  </span>
                </MenuItem>
              ))
            }
          </Chip>
          {video && (
            <Chip label={`${recipe.duration} 秒`} title="视频时长">
              {(close) =>
                (limits?.durations ?? DURATIONS).map((d) => (
                  <MenuItem
                    key={d}
                    picked={d === recipe.duration}
                    onPick={() => {
                      set({ duration: d })
                      close()
                    }}
                  >
                    {d} 秒
                  </MenuItem>
                ))
              }
            </Chip>
          )}
          {video && (
            <Chip label={`${recipe.fps} 帧/秒`} title="帧率">
              {(close) =>
                (limits?.fps ?? FRAME_RATES).map((f) => (
                  <MenuItem
                    key={f}
                    picked={f === recipe.fps}
                    onPick={() => {
                      set({ fps: f })
                      close()
                    }}
                  >
                    {f} 帧/秒
                  </MenuItem>
                ))
              }
            </Chip>
          )}
          <Chip label={`${recipe.count} ${video ? '段' : '张'}`} title={video ? '每次生成几段' : '每次生成几张'}>
            {(close) =>
              [1, 2, 3, 4].map((n) => (
                <MenuItem
                  key={n}
                  picked={n === recipe.count}
                  onPick={() => {
                    set({ count: n })
                    close()
                  }}
                >
                  {n} {video ? '段' : '张'}
                </MenuItem>
              ))
            }
          </Chip>
          <Chip label={recipe.seed === null ? '随机种子' : `种子 ${recipe.seed}`} title="种子：固定后同样的配方画出同样的图">
            {() => (
              <>
                <MenuItem picked={recipe.seed === null} onPick={() => set({ seed: null })}>
                  每次随机
                </MenuItem>
                <MenuItem picked={recipe.seed !== null} onPick={() => recipe.seed === null && set({ seed: lastSeed ?? 0 })}>
                  固定
                </MenuItem>
                {recipe.seed !== null && <NumberField value={recipe.seed} min={0} max={2 ** 32 - 1} onCommit={(seed) => set({ seed })} />}
              </>
            )}
          </Chip>
          {!negative && !recipe.negative && (
            <button className="chip quiet" onClick={() => setNegative(true)}>
              + 不要出现
            </button>
          )}
          {sweep && (
            <button
              className="chip quiet"
              aria-pressed={sweep.on}
              title="按一两个参数的几个值各生成一张，排成网格对比"
              onClick={sweep.toggle}
            >
              扫描
            </button>
          )}
        </div>
        {sweep?.on && sweep.fields}
      </fieldset>
      <div className="bar-foot">
        <RunStatus store={store} status={status} run={run} className="bar-status" {...(onFix ? { onFix } : {})} />
        <div className="bar-actions">{actions}</div>
      </div>
      {details}
    </div>
  )
}

const NEED_KIND: Record<Need['kind'], string> = { model: '模型', lora: 'LoRA', vae: 'VAE', plugin: '插件' }
const needName = (need: Need) => `${NEED_KIND[need.kind]} ${need.kind === 'plugin' ? need.name : need.ref.name}`
/** The short hash A1111 and Civitai show, which tells the user which file is meant. */
const shortHash = (ref: ModelRef) => ref.autov2 ?? (ref.sha256 ? autoV2(ref.sha256) : undefined)

/**
 * One thing a recipe lacks, with what gets it: a file a backend here offers taken into the recipe, one only a site may
 * have found by its hash and queued, the plugin installed from the catalog, turned back on or allowed to run. What came
 * of a lookup shows in the row, as the menu stays open.
 */
function NeedRow({ store, need, onUse }: { store: Store; need: Need; onUse: () => void }) {
  const [note, setNote] = useState<string | null>(null)
  const hash = need.kind === 'plugin' ? undefined : shortHash(need.ref)
  const get = async (ref: ModelRef) => {
    setNote('查找中…')
    setNote((await act.sites.fetchRef(ref)) ?? '正在下载')
  }
  const link = (label: string, onClick: () => void) => (
    <button className="link" onClick={onClick}>
      {label}
    </button>
  )
  const quiet = (text: string) => <span className="quiet-inline">{text}</span>
  const action =
    need.kind === 'plugin' ? (
      need.state === 'missing' ? (
        <CatalogInstall store={store} plugin={need.id} />
      ) : need.state === 'off' || need.state === 'struck' ? (
        link('启用', () => void api.enablePlugin(need.id, true).catch(act.failed))
      ) : need.state === 'needs-consent' ? (
        <Consent plugin={need} />
      ) : (
        quiet(PLUGIN_STATE[need.state])
      )
    ) : need.here === 'offered' ? (
      link('使用本机文件', onUse)
    ) : need.here === 'library' ? (
      quiet('本机已有，后端尚未提供')
    ) : hash ? (
      link('下载', () => void get(need.ref))
    ) : (
      quiet('没有记下哈希，无法查找')
    )
  return (
    <div className="need-row">
      <span>
        {needName(need)}
        {hash && <span className="quiet-inline">AutoV2 {hash}</span>}
      </span>
      {note ? quiet(note) : action}
    </div>
  )
}

/** A row's key, new once its need changes, so what came of a lookup gives way to what the need now takes. */
const needKey = (need: Need, i: number) => `${i}:${needName(need)}:${need.kind === 'plugin' ? need.state : need.here}`

/**
 * Whether the recipe can run here: 就绪, 检查中 while a plugin starts, or how many things it lacks, each in its menu
 * with what gets it. Nothing when the recipe names no model, which the bar's status already explains.
 */
function ReadinessChip({ store, state, onUse }: { store: Store; state: Readiness; onUse: () => void }) {
  if (!state) return null
  if ('ready' in state || 'checking' in state) {
    return (
      <span
        className={`readiness${'ready' in state ? ' ready' : ''}`}
        title={'ready' in state ? '配方用到的模型和插件本机都有' : '插件还在启动，稍后再看配方缺什么'}
      >
        {'ready' in state ? '就绪' : '检查中'}
      </span>
    )
  }
  return (
    <span className="readiness">
      <Chip label={`缺 ${state.needs.length} 项`} title="配方用到、本机还没有的模型和插件">
        {() => state.needs.map((need, i) => <NeedRow key={needKey(need, i)} store={store} need={need} onUse={onUse} />)}
      </Chip>
    </span>
  )
}

/**
 * The picture's details inside its bar, for when the 3D view is off: one tab per detail layer with its settings in
 * short, and the open tab's settings unfolded underneath.
 */
function Details({
  store,
  id,
  tab,
  onTab,
  run,
  fresh,
}: {
  store: Store
  id: string
  tab: number | null
  onTab(tab: number | null): void
  run: RunState | undefined
  fresh: Freshness
}) {
  const lines = useSummaries(store, id)
  const content = useCardContent(store, id, tab ?? 0, run, fresh)
  const layers = useDetailLayers(store)
  return (
    <div className="bar-details">
      <div className="detail-tabs" role="tablist">
        {layers.map(
          (layer, i) =>
            i > 0 && (
              <button
                key={layer.name}
                role="tab"
                aria-selected={tab === i}
                className="detail-tab"
                style={{ '--hue': layer.hue } as CSSProperties}
                onClick={() => onTab(tab === i ? null : i)}
              >
                <span className="detail-name">{layer.name}</span>
                <span className="detail-line">{lines[i]?.join(' · ')}</span>
              </button>
            ),
        )}
      </div>
      {tab !== null && (
        <div className="detail-body" role="tabpanel" style={{ '--hue': layers[tab]?.hue } as CSSProperties}>
          {content?.body}
        </div>
      )}
    </div>
  )
}

/** What a run's state and the picture's freshness say, or null when there is nothing to say. */
export function statusOf(run: RunState | undefined, fresh: ReturnType<typeof freshness>): { text: string; bad: boolean } | null {
  if (run?.state === 'running') {
    const eta = run.etaSeconds !== undefined && run.etaSeconds >= 1 ? ` · 剩余约 ${Math.ceil(run.etaSeconds)} 秒` : ''
    return { text: `${run.phase ?? '生成中'} ${Math.round(run.progress * 100)}%${eta}${costText(run)}`, bad: false }
  }
  if (run?.state === 'queued') return { text: `排队中${costText(run)}`, bad: false }
  if (run?.state === 'failed') return { text: `生成失败：${run.message}`, bad: true }
  if (fresh === 'empty') return { text: '尚未生成', bad: false }
  if (fresh === 'stale-recipe') return { text: '已过期：描述或参数已更改', bad: false }
  if (fresh === 'stale-inputs') return { text: '已过期：输入图片已更改', bad: false }
  return null
}

/**
 * The status with the backends' checks added, one per model the run makes the recipe with: refusals always show,
 * naming their models when there are several; how long and what a run would cost, summed over the models that would
 * run, only while nothing runs. A run of several makes each with a request of its own, so it costs that many times one.
 */
function withCheck(status: { text: string; bad: boolean } | null, checks: ModelCheck[] | null, busy: boolean, count: number) {
  if (!checks || busy) return status
  const refusals = checks
    .filter((c) => !c.result.ok)
    .map((c) => `${checks.length > 1 ? `${c.model}：` : ''}${c.result.reason ?? '后端说这样跑不了'}`)
  const fine = checks.filter((c) => c.result.ok)
  const timed = fine.flatMap((c) => c.result.seconds ?? [])
  const costs = sumCosts(fine.flatMap(({ result: { cost } }) => (cost ? [{ ...cost, amount: cost.amount * count }] : [])))
  const estimate = [
    timed.length ? `约 ${Math.max(1, Math.round(timed.reduce((a, b) => a + b, 0)))} 秒` : '',
    costs.length ? `预计花费 ${costs.map(money).join(' + ')}` : '',
  ]
    .filter(Boolean)
    .join(' · ')
  if (refusals.length) return { text: [...refusals, estimate].filter(Boolean).join(' · '), bad: true }
  if (!estimate) return status
  return status ? { ...status, text: `${status.text} · ${estimate}` } : { text: estimate, bad: false }
}

/** The run button's word for the picture's state. */
export function runLabel(run: RunState | undefined, fresh: ReturnType<typeof freshness>): string {
  if (run?.state === 'failed') return '重试'
  if (fresh === 'empty') return '生成'
  if (isStale(fresh)) return '重新生成'
  return '再生成一张'
}

/** The bar of a picture on the canvas. */
export function NodeBar({
  store,
  id,
  tab,
  onTab,
  onVariant,
  onOpen,
  onDraw,
  also,
  setAlso,
  onModels,
  onSweep,
  onReview,
}: {
  store: Store
  id: string
  /** With the 3D view off: the detail tab open in the bar, if any. */
  tab: number | null
  onTab(tab: number | null): void
  onVariant(): void
  onOpen(): void
  onDraw(): void
  /** The other models picked to make the recipe with too. */
  also: act.ModelPick[]
  setAlso(also: act.ModelPick[]): void
  /** Runs the picture and makes its recipe with each of `others` too. */
  onModels(others: act.ModelPick[]): void
  /** Makes the picture's sweep grid of `cells`, in a frame named `title`. */
  onSweep(cells: Cell[], title: string): void
  /** Reviews the picture's results. */
  onReview(): void
}) {
  // A phone's screen has no room for the stack, so there the details are the bar's tabs whatever the preference says.
  const narrow = useNarrow()
  const depthView = useStore(store, (s) => s.preferences.depthView) && !narrow
  const doc = useStore(store, (s) => s.doc)
  const backend = useStore(store, (s) => s.backend)
  const library = useStore(store, (s) => s.models.models)
  const plugins = useStore(store, (s) => s.plugins.plugins)
  const run = useStore(store, (s) => s.runs.get(id))
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const mayRun = useStore(store, (s) => holds(s, 'run'))
  const p = readImage(doc.nodes[id])
  const others = p?.recipe
    ? othersOf(
        also,
        p.recipe,
        backend,
        inputEdges(doc, id).map((e) => e.role),
      )
    : []
  const check = useCheck(store, id, others)
  const [renaming, setRenaming] = useState(false)
  const [sweeping, setSweeping] = useState(false)
  // The picture a run was asked of while its recipe lacked something, whose bar then says what. The run still goes:
  // while the backends start, a model they are about to offer is missing too, and the kernel keeps such a run.
  const [askedRun, setAskedRun] = useState<string | null>(null)
  const key = useKeyOf(store)
  if (!p) return null
  const result = currentResult(p)
  const fresh = freshness(doc, id)
  const busy = run?.state === 'running' || run?.state === 'queued'
  const ready = p.recipe && readiness(p.recipe, backend, library, plugins, result?.made?.provenance)
  const needs = ready && 'needs' in ready ? ready.needs : []
  // Taken when the user asks, as one step to undo: a file showing up on its own does not change the recipe.
  const fill = ready && 'needs' in ready ? ready.fill : undefined
  const use = () => void (fill && act.setRecipe(store, id, fill))
  const go = () => {
    if (needs.length) setAskedRun(id)
    if (others.length) onModels(others)
    else void act.run(store, [id])
  }
  // The desktop app drags a picture out with Alt; a browser saves it instead.
  const shown = shownResult(p)
  const save =
    !shell && shown ? (
      <IconButton
        label="下载"
        onClick={() => act.download(assetUrl(shown.asset), `${p.name}${shown.asset.slice(shown.asset.lastIndexOf('.'))}`)}
      >
        <Import />
      </IconButton>
    ) : null

  const head = renaming ? (
    <input
      className="rename"
      defaultValue={p.name}
      autoFocus
      onBlur={(e) => {
        setRenaming(false)
        const name = e.currentTarget.value.trim()
        if (name && name !== p.name) void act.rename(id, name)
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && !e.nativeEvent.isComposing) e.currentTarget.blur()
        if (e.key === 'Escape') {
          e.stopPropagation()
          setRenaming(false)
        }
      }}
    />
  ) : (
    <>
      <span className="name" onDoubleClick={mayEdit ? () => setRenaming(true) : undefined} title={mayEdit ? '双击改名' : undefined}>
        {p.name}
      </span>
      {result?.made?.cost && (
        <span className="quiet-inline cost" title="生成这一张的花费">
          {money(result.made.cost)}
        </span>
      )}
    </>
  )

  // The stack of the recipe's results, each to show on the canvas, and all of them to review.
  const results =
    p.results.length > 1 ? (
      <div className="bar-stack">
        <div className="bar-results">
          {p.results
            .map((r, i) => ({ r, i, still: stillOf(r) }))
            .slice(-SHOWN)
            .map(({ r, i, still }) => (
              <button
                key={r.asset + i}
                className={i === p.current ? 'current' : ''}
                disabled={!mayEdit}
                onClick={() => void act.setCurrent(id, i)}
                aria-label={`第 ${i + 1} 张`}
                title={[`第 ${i + 1} 张`, r.made && `种子 ${r.made.seed}`, r.made?.cost && `花费 ${money(r.made.cost)}`]
                  .filter(Boolean)
                  .join(' · ')}
              >
                {still ? <img src={thumbUrl(still)} alt="" draggable={false} /> : <span className="thumb-empty" />}
              </button>
            ))}
          {p.results.length > SHOWN && <span className="quiet-inline">共 {p.results.length} 张</span>}
        </div>
        <IconButton label={`检阅 ${key('review')}`} small onClick={onReview}>
          <Stack />
        </IconButton>
      </div>
    ) : null

  if (!p.recipe) {
    return (
      <div className="bar">
        <div className="bar-head">
          {head}
          <span className="quiet-inline">导入 · {result ? `${result.width}×${result.height}` : ''}</span>
        </div>
        <div className="bar-foot">
          <span />
          <div className="bar-actions">
            {save}
            {mayEdit && (
              <IconButton label="用它画一张新图" primary onClick={onDraw}>
                <Variant />
              </IconButton>
            )}
          </div>
        </div>
      </div>
    )
  }

  const roles = inputEdges(doc, id).map((e) => e.role)
  const inputs = inputEdges(doc, id).map(({ edge, role }) => {
    const source = readImage(doc.nodes[edge.from.node])
    const r = source && currentResult(source)
    return { key: edge.id, role, name: source?.name ?? '?', asset: r ? r.asset : null, remove: () => void act.disconnect(edge.id) }
  })

  return (
    <Bar
      store={store}
      recipe={p.recipe}
      doc={doc}
      backend={backend}
      library={library}
      onKeys={(plugin) => store.set({ place: placeAt('engine', plugin) })}
      set={(patch) => void act.setRecipe(store, id, patch)}
      latestPrompt={() => act.latestPrompt(store, id)}
      others={others}
      setOthers={setAlso}
      submit={(prompt) => void act.setRecipe(store, id, { prompt }).then(go)}
      head={head}
      inputs={inputs}
      results={results}
      status={
        askedRun === id && needs.length && !busy
          ? { text: `缺：${needs.map(needName).join('、')}`, bad: true }
          : withCheck(statusOf(run, fresh), check, busy, p.recipe.count)
      }
      run={run}
      {...(mayRun ? { onFix: (index: number) => void act.applyFix(id, index) } : {})}
      lastSeed={result?.made?.seed}
      readOnly={!mayEdit}
      sweep={{
        on: sweeping,
        toggle: () => setSweeping(!sweeping),
        fields: <SweepFields store={store} id={id} recipe={p.recipe} backend={backend} roles={roles} create={onSweep} />,
      }}
      details={depthView ? undefined : <Details store={store} id={id} tab={tab} onTab={onTab} run={run} fresh={fresh} />}
      actions={
        <>
          {mayEdit && <ReadinessChip store={store} state={ready} onUse={use} />}
          {save}
          {result && mayEdit && (
            <IconButton
              label={`${result.liked ? '取消喜欢' : '喜欢'} ${key('like')}`}
              onClick={() => void act.like(store, [id], !result.liked)}
            >
              <Heart filled={!!result.liked} />
            </IconButton>
          )}
          {mayEdit && mayRun && (
            <IconButton label={`变体：同样的配方换个种子 ${key('variant')}`} onClick={onVariant}>
              <Variant />
            </IconButton>
          )}
          {depthView && (
            <IconButton label={`细节：采样、LoRA、模型和输入 ${key('openDepth')}`} onClick={onOpen}>
              <Layers />
            </IconButton>
          )}
          {mayRun &&
            (busy ? <CancelButton onClick={() => void api.cancel(id)} /> : <RunButton label={runLabel(run, fresh)} onClick={go} />)}
        </>
      }
    />
  )
}

const NO_MODEL = '还没有可用的模型'

/** The bar of a picture not made yet. */
export function DraftBar({
  store,
  draft,
  change,
  create,
  cancel,
}: {
  store: Store
  draft: act.Draft
  change(update: (draft: act.Draft) => act.Draft): void
  /** With `start`, makes it with its own model and each of `others`. */
  create(start: boolean, others: act.ModelPick[]): void
  cancel(): void
}) {
  const backend = useStore(store, (s) => s.backend)
  const doc = useStore(store, (s) => s.doc)
  const library = useStore(store, (s) => s.models.models)
  const others = othersOf(
    draft.also,
    draft.recipe,
    backend,
    draft.inputs.map((i) => i.role),
  )
  const inputs = draft.inputs.map((input) => {
    const source = readImage(doc.nodes[input.from])
    const r = source && currentResult(source)
    return {
      key: input.from,
      role: input.role,
      name: source?.name ?? '?',
      asset: r ? r.asset : null,
      remove: () => change((d) => ({ ...d, inputs: d.inputs.filter((x) => x.from !== input.from) })),
    }
  })
  const runnable = runnableModels(backend)
  // With no model that can run, a new picture would only fail, or never start: the bar says where to get one instead.
  // While the backends are starting that is not known yet, and a picture asked for meanwhile waits for its backend.
  const none = !backend.starting && runnable.length === 0
  const make = () => !none && create(true, others)
  // The model the draft was given, not picked. A draft opened before any model could run, as in the first seconds
  // after launch, gets the one a new picture would start on once one can; a model the person picked stays, and so
  // does one a ref names, as a model dragged from the 模型库 that nothing here runs: the bar says what it lacks.
  const given = useRef(draft.recipe.model)
  const model = draft.recipe.model
  const named = draft.recipe.refs.some((r) => r.kind === 'model')
  const refill = runnable.length > 0 && model === given.current && !named && !runnable.some((m) => m.id === model)
  useEffect(() => {
    if (!refill) return
    const { model, tier } = act.newRecipe(store)
    given.current = model
    change((d) => ({ ...d, recipe: fitRecipe({ ...d.recipe, model, tier }, store.state.backend) }))
  }, [refill, store, change])
  return (
    <Bar
      store={store}
      recipe={draft.recipe}
      doc={doc}
      backend={backend}
      library={library}
      onKeys={(plugin) => store.set({ place: placeAt('engine', plugin) })}
      set={(patch) => change((d) => ({ ...d, recipe: { ...d.recipe, ...patch } }))}
      latestPrompt={() => draft.recipe.prompt}
      others={others}
      setOthers={(also) => change((d) => ({ ...d, also }))}
      submit={make}
      autoFocus
      onEscape={cancel}
      head={<span className="name quiet-name">新图</span>}
      inputs={inputs}
      status={none ? { text: `${NO_MODEL}：请在「设置 › 引擎」中安装引擎，或接入云端平台`, bad: true } : null}
      actions={
        <>
          <CancelButton label="不要这张图 Esc" onClick={cancel} />
          <RunButton label="生成" {...(none ? { blocked: NO_MODEL } : {})} onClick={make} />
        </>
      }
    />
  )
}
