/**
 * The recipe's pieces the cards and the inspector share: the menus of size, tier, count, seed, a video's length and
 * frame rate, what it makes and what must not appear, 对比 for other models, whether the recipe can run here and what a
 * run takes and costs. Each menu offers only what the model takes.
 */
import type { ProjectDocument } from '@picreation/core'
import type { Cost, ModelRef } from '@picreation/plugin-api'
import { Fragment, useState } from 'react'
import type { BackendInfo, BackendModel, RunState } from '@picreation/kernel/shared/api'
import {
  canMake,
  type Freshness,
  isStale,
  modelBlocker,
  money,
  readImage,
  sumCosts,
  type Recipe,
  type Role,
} from '@picreation/kernel/shared/image'
import { autoV2 } from '@picreation/kernel/shared/models'
import { type Need, type Readiness } from '@picreation/kernel/shared/readiness'
import { addTriggers, dropTriggers, hasTrigger } from '@picreation/kernel/shared/triggers'
import * as act from '../actions'
import { api } from '../bridge'
import { useMachines } from '../chrome/settings/Machines'
import { PLUGIN_STATE } from '../chrome/settings/Plugins'
import { modelName, priceText, runSeconds, tierName } from '../labels'
import { placeAt } from '../places/places'
import { holds, useStore, type Store } from '../store'
import { Chip as Tag, Unavailable } from '../ui/labels'
import { Chip, MenuItem, NumberField } from './controls'
import { type ModelCheck } from './hooks/useCheck'
import { CatalogInstall } from './MissingNode'
import { placeName, runBlocker } from './ModelPicker'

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
export const shapeOf = (width: number, height: number) => `${width / gcd(width, height)}:${height / gcd(width, height)}`

/** The sizes `model` takes, by their shape, or the usual ones when it does not say. */
const sizesOf = (model: BackendModel | undefined) =>
  model?.limits?.sizes?.map((s) => ({ label: shapeOf(s.width, s.height), ...s })) ?? SIZES

/** What the size chip says: the recipe's shape among the sizes its model takes, or its size in px when none is it. */
export function sizeLabel(model: BackendModel | undefined, recipe: Recipe): string {
  const size = sizesOf(model).find((s) => s.width === recipe.width && s.height === recipe.height)
  return size ? size.label : `${recipe.width}×${recipe.height}`
}

/** What a chip's menu gets: the recipe's model as its backend has it, how to change the recipe, and how to close. */
interface ItemsProps {
  model: BackendModel | undefined
  recipe: Recipe
  /** Several pictures that differ in what the menu sets: none of its items is theirs. */
  mixed?: boolean
  set(patch: Partial<Recipe>): void
  close(): void
}

/** The 档位 chip's menu: each tier of the model, with its price where the backend gives one. */
export function TierItems({ model, recipe, mixed, set, close }: ItemsProps) {
  return model?.tiers.map((tier) => {
    const cost = model.prices?.find((p) => p.tier === tier)
    return (
      <MenuItem
        key={tier}
        picked={!mixed && tier === recipe.tier}
        onPick={() => {
          set({ tier })
          close()
        }}
      >
        {tierName(tier)}
        {cost && <span className="quiet-inline">{priceText(cost)}</span>}
      </MenuItem>
    )
  })
}

/** The size chip's menu: each size the model takes, by its shape and its px. */
export function SizeItems({ model, recipe, mixed, set, close }: ItemsProps) {
  return sizesOf(model).map((s) => (
    <MenuItem
      key={s.label}
      picked={!mixed && s.width === recipe.width && s.height === recipe.height}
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

/** The 时长 chip's menu: each length a video of the model can be. */
export function DurationItems({ model, recipe, set, close }: ItemsProps) {
  return (model?.limits?.durations ?? DURATIONS).map((d) => (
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

/** What a run can make, as the chip names it. */
const OUTPUTS = [
  { output: 'image', name: '图片' },
  { output: 'video', name: '视频' },
] as const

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
 * The 对比 chip's menu: every other model and tier that can make what the recipe makes, each a toggle that adds it to
 * the run, so the recipe is made with each one added too, each into a picture of its own, then shown side by side. One
 * that cannot take the recipe's inputs, or cannot run where it runs, cannot be added and says why.
 */
export function CompareMenu({
  backend,
  recipe,
  roles,
  also,
  toggle,
}: {
  backend: BackendInfo
  recipe: Recipe
  roles: Role[]
  also: act.ModelPick[]
  toggle(pick: act.ModelPick): void
}) {
  // A model several backends offer is listed once, by the entry of the backend it runs on.
  const models = backend.models.filter((m, i, all) => all.findIndex((o) => o.id === m.id) === i && canMake(backend, m.id, recipe.output))
  return models.flatMap((m) => {
    const blocker = modelBlocker(backend, m.id, roles) ?? runBlocker(backend, m.id)?.reason ?? null
    return m.tiers.flatMap((tier) => {
      if (m.id === recipe.model && tier === recipe.tier) return []
      const name = modelName(backend, [], { model: m.id, tier, refs: [] })
      const added = also.some((a) => a.model === m.id && a.tier === tier)
      return [
        <button
          key={`${m.id}/${tier}`}
          className="menu-item"
          role="menuitemcheckbox"
          aria-checked={added}
          aria-label={`同时用 ${name} 生成`}
          title={blocker ?? undefined}
          disabled={!!blocker}
          onClick={() => toggle({ model: m.id, tier })}
        >
          {name}
          <span className="menu-check">{added ? '✓' : '+'}</span>
        </button>,
      ]
    })
  })
}

/**
 * The trigger words of the recipe's LoRAs: one the description has can be taken out of it, one it lacks put back. A click
 * builds on the description as last written (`latestPrompt`), which can be newer than `prompt`.
 */
export function Triggers({
  words,
  prompt,
  latestPrompt,
  setPrompt,
}: {
  words: string[]
  prompt: string
  latestPrompt(): string
  setPrompt(prompt: string): void
}) {
  if (!words.length) return null
  return (
    <div className="triggers">
      <span>触发词</span>
      {words.map((word) =>
        hasTrigger(prompt, word) ? (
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
          <button key={word} className="trigger missing" title="加回描述" onClick={() => setPrompt(addTriggers(latestPrompt(), [word]))}>
            + {word}
          </button>
        ),
      )}
    </div>
  )
}

/** The 种子 chip's menu: a new seed every run, or one fixed, `lastSeed` to start with, which can be typed. */
export function SeedItems({ recipe, set, lastSeed }: Omit<ItemsProps, 'model' | 'close'> & { lastSeed: number | undefined }) {
  return (
    <>
      <MenuItem picked={recipe.seed === null} onPick={() => set({ seed: null })}>
        每次随机
      </MenuItem>
      <MenuItem picked={recipe.seed !== null} onPick={() => recipe.seed === null && set({ seed: lastSeed ?? 0 })}>
        固定
      </MenuItem>
      {recipe.seed !== null && <NumberField value={recipe.seed} min={0} max={2 ** 32 - 1} onCommit={(seed) => set({ seed })} />}
    </>
  )
}

/** The 张数 chip's menu: how many pictures, or clips, one run makes. */
export function CountItems({ recipe, mixed, set, close }: Omit<ItemsProps, 'model'>) {
  const unit = recipe.output === 'video' ? '段' : '张'
  return [1, 2, 3, 4].map((n) => (
    <MenuItem
      key={n}
      picked={!mixed && n === recipe.count}
      onPick={() => {
        set({ count: n })
        close()
      }}
    >
      {n} {unit}
    </MenuItem>
  ))
}

/** The 帧率 chip's menu: each frame rate a video of the model can have. */
export function FpsItems({ model, recipe, set, close }: ItemsProps) {
  return (model?.limits?.fps ?? FRAME_RATES).map((f) => (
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

/**
 * What the backend's models can make, and what the recipe makes now, so a video can be turned back into a picture on a
 * backend that makes no videos.
 */
export const outputsOf = (backend: BackendInfo, recipe: Recipe) =>
  OUTPUTS.filter(({ output }) => output === recipe.output || backend.models.some((m) => canMake(backend, m.id, output)))

/** What the 图片/视频 chip says the recipe makes. */
export const outputName = (recipe: Recipe) => OUTPUTS.find((o) => o.output === recipe.output)?.name ?? recipe.output

/** The 图片/视频 chip's menu: each of `outputs`; `set` is to fit the recipe to what it then makes. */
export function OutputItems({ outputs, recipe, set, close }: Omit<ItemsProps, 'model'> & { outputs: (typeof OUTPUTS)[number][] }) {
  return outputs.map(({ output, name }) => (
    <MenuItem
      key={output}
      picked={output === recipe.output}
      onPick={() => {
        if (output !== recipe.output) set({ output })
        close()
      }}
    >
      {name}
    </MenuItem>
  ))
}

/** A name that a double-click turns into a field to rename it in, on a page that may edit; Enter keeps it, Esc does not. */
export function Rename({ name, mayEdit, rename }: { name: string; mayEdit: boolean; rename(name: string): void }) {
  const [renaming, setRenaming] = useState(false)
  if (!renaming)
    return (
      <span className="name" onDoubleClick={mayEdit ? () => setRenaming(true) : undefined} title={mayEdit ? '双击改名' : undefined}>
        {name}
      </span>
    )
  return (
    <input
      className="rename"
      defaultValue={name}
      autoFocus
      onBlur={(e) => {
        setRenaming(false)
        const next = e.currentTarget.value.trim()
        if (next && next !== name) rename(next)
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && !e.nativeEvent.isComposing) e.currentTarget.blur()
        if (e.key === 'Escape') {
          e.stopPropagation()
          setRenaming(false)
        }
      }}
    />
  )
}

const NEED_KIND: Record<Need['kind'], string> = { model: '模型', lora: 'LoRA', vae: 'VAE', plugin: '插件' }
const needName = (need: Need) => `${NEED_KIND[need.kind]} ${need.kind === 'plugin' ? need.name : need.ref.name}`
/** The short hash A1111 and Civitai show, which tells the user which file is meant. */
const shortHash = (ref: ModelRef) => ref.autov2 ?? (ref.sha256 ? autoV2(ref.sha256) : undefined)

/**
 * One thing a recipe lacks, with what gets it: a file a backend here offers taken into the recipe, one only a site may
 * have found by its hash and queued or, with no hash, looked for on the sites in the 模型库's 发现, the plugin installed
 * from the catalog, turned back on or allowed to run, or the model run on a remote machine that holds it. What came of a lookup shows in the row, as the menu stays open.
 */
function NeedRow({ store, need, onUse }: { store: Store; need: Need; onUse: () => void }) {
  const [note, setNote] = useState<string | null>(null)
  const backend = useStore(store, (s) => s.backend)
  const mayAdmin = useStore(store, (s) => holds(s, 'admin'))
  // On a server a member asks its owner for a model's download, which starts once approved.
  const mayAsk = useStore(store, (s) => s.serverState !== undefined && holds(s, 'own'))
  const remote = need.kind !== 'plugin' && need.here === 'remote' ? need.machines : []
  const { machines } = useMachines(store, remote.length > 0)
  /** A remote place by its machine's name, or by its backend's where that machine has two that offer the model. */
  const placeOn = (machine: string, place: string) => {
    const m = machines?.machines.find((x) => x.id === machine)
    return m && remote.filter((r) => r.machine === machine).length === 1 ? m.name : placeName(backend, place).name
  }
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
  // Downloading a model and turning a plugin on change the machine: a page that may not shows where they would be.
  const machineLink = (label: string, onClick: () => void) =>
    mayAdmin ? (
      link(label, onClick)
    ) : (
      <Unavailable look="link" reason="admin">
        {label}
      </Unavailable>
    )
  const downloadLink = (ref: ModelRef) =>
    !mayAdmin && mayAsk ? link('请求下载', () => void get(ref)) : machineLink('下载', () => void get(ref))
  const quiet = (text: string) => <span className="quiet-inline">{text}</span>
  const action =
    need.kind === 'plugin' ? (
      need.state === 'missing' ? (
        <CatalogInstall store={store} plugin={need.id} />
      ) : need.state === 'off' || need.state === 'struck' ? (
        machineLink('启用', () => void api.enablePlugin(need.id, true).catch(act.failed))
      ) : (
        quiet(PLUGIN_STATE[need.state])
      )
    ) : need.here === 'offered' ? (
      link('使用本机文件', onUse)
    ) : need.here === 'remote' ? (
      <>
        {need.machines.map(({ machine, backend: place }) => (
          <Fragment key={place}>
            {link(`改到 ${placeOn(machine, place)} 上运行`, () => {
              onUse()
              void api.runOn(need.model, place).catch(act.failed)
            })}
          </Fragment>
        ))}
        {hash && downloadLink(need.ref)}
      </>
    ) : need.here === 'library' ? (
      quiet('本机已有，后端尚未提供')
    ) : hash ? (
      downloadLink(need.ref)
    ) : (
      // Without a hash no site can be asked for the file, so the person looks for it on the sites themselves.
      <>
        {quiet('没有记下哈希，无法查找')}
        {machineLink('去模型网站', () => store.set({ place: placeAt('sites') }))}
      </>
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
export function ReadinessChip({ store, state, onUse }: { store: Store; state: Readiness; onUse: () => void }) {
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
 * What a picture's status line shows: its words, whether they are bad news, and for a run, how far it is (0 to 1),
 * about how many seconds are left, and what it is about to cost, each shown as a control of its own.
 */
export interface StatusLine {
  text: string
  bad: boolean
  progress?: number
  eta?: number
  cost?: Cost
}

/** What a run's state and the picture's freshness say, or null when there is nothing to say. */
export function statusOf(run: RunState | undefined, fresh: Freshness): StatusLine | null {
  if (run?.state === 'running') {
    const eta = run.etaSeconds !== undefined && run.etaSeconds >= 1 ? { eta: Math.ceil(run.etaSeconds) } : {}
    return { text: run.phase ?? '生成中', bad: false, progress: run.progress, ...eta, ...(run.cost && { cost: run.cost }) }
  }
  if (run?.state === 'queued') return { text: '排队中', bad: false, ...(run.cost && { cost: run.cost }) }
  if (run?.state === 'failed') return { text: `生成失败：${run.message}`, bad: true }
  if (fresh === 'empty') return { text: '尚未生成', bad: false }
  const why = staleWhy(fresh)
  return why ? { text: `已过期：${why}`, bad: false } : null
}

/** Why a picture's result no longer matches it, as its 已改动 badge and the inspector say; null while it matches. */
export function staleWhy(fresh: Freshness): string | null {
  if (fresh === 'stale-both') return '描述或参数已更改，输入图片已更改'
  if (fresh === 'stale-recipe') return '描述或参数已更改'
  if (fresh === 'stale-inputs') return '输入图片已更改'
  return null
}

/** About how long a run takes and what it costs. */
export interface Estimated {
  seconds?: number
  costs: Cost[]
}

/**
 * What the backends' checks say a run takes and costs, summed over the models it makes the recipe with, on the backend
 * each runs on. A run of several makes each with a request of its own, so it costs that many times one.
 */
export function checked(checks: ModelCheck[] | null, count: number): Estimated | null {
  const fine = checks?.filter((c) => c.result.ok) ?? []
  const timed = fine.flatMap((c) => c.result.seconds ?? [])
  return {
    ...(timed.length ? { seconds: timed.reduce((a, b) => a + b, 0) } : {}),
    costs: sumCosts(fine.flatMap(({ result: { cost } }) => (cost ? [{ ...cost, amount: cost.amount * count }] : []))),
  }
}

/** The estimate beside the run button: a time chip and a chip per currency it costs in, each only when known. */
export function Estimate({ estimate }: { estimate: Estimated | null }) {
  if (!estimate || (estimate.seconds === undefined && !estimate.costs.length)) return null
  return (
    <span className="run-estimate" title="预计时间和花费">
      {estimate.seconds !== undefined && <Tag>约 {Math.max(1, Math.round(estimate.seconds))} 秒</Tag>}
      {estimate.costs.map((c) => (
        <Tag key={c.currency} tone="warn">
          {money(c)}
        </Tag>
      ))}
    </span>
  )
}

/** The run button's word for the picture's state. */
export function runLabel(run: RunState | undefined, fresh: Freshness): string {
  if (run?.state === 'failed') return '重试'
  if (fresh === 'empty') return '生成'
  if (isStale(fresh)) return '重新生成'
  return '再生成一张'
}

/**
 * What a run of `recipe` takes and costs on the backend its model runs on, as that backend declares it, or as the runs
 * of it in `doc` took; only a price per run is known before the size of what it makes. Nothing while it cannot run.
 */
export function declared(info: BackendInfo, doc: ProjectDocument, recipe: Recipe): Estimated | null {
  const model = info.models.find((m) => m.id === recipe.model)
  if (!model || runBlocker(info, recipe.model)) return null
  const seconds = runSeconds(
    model,
    Object.values(doc.nodes).flatMap((node) => readImage(node)?.results ?? []),
  )
  const price = model.prices?.find((p) => p.tier === recipe.tier && p.per === 'run')
  return {
    ...(seconds === undefined ? {} : { seconds: seconds * recipe.count }),
    costs: price ? [{ amount: price.amount * recipe.count, currency: price.currency }] : [],
  }
}
