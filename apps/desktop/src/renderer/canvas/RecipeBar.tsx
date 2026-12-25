/**
 * The recipe's pieces the cards and the inspector share: the menus of size, tier, count, seed, a video's length and
 * frame rate, what it makes and what must not appear, 对比 for other models, whether the recipe can run here and what a
 * run takes and costs. Each menu offers only what the model takes.
 */
import type { ProjectDocument } from '@picreation/core'
import type { Cost, ModelRef } from '@picreation/plugin-api'
import { useState } from 'react'
import {
  leftOf,
  type BackendInfo,
  type BackendModel,
  type Contribution,
  type EnvInfo,
  type OpenRequest,
  type RunState,
} from '@picreation/kernel/shared/api'
import { onColab } from '@picreation/kernel/shared/calls/colab'
import { SERVER_MACHINE } from '@picreation/kernel/shared/calls/machines'
import { offerWords, stepsShown } from '@picreation/kernel/shared/places'
import type { StepCheck } from '@picreation/kernel/shared/steps'
import {
  canMake,
  type Freshness,
  inputIssue,
  isStale,
  levelOf,
  modelBlocker,
  money,
  placeOf,
  QUALITY_LEVELS,
  readImage,
  remakesSame,
  stepChain,
  sumCosts,
  type Recipe,
  type Result,
  type Role,
  type Socket,
  unfitWords,
  USUAL_SIZES,
} from '@picreation/kernel/shared/image'
import { droppedWords, withoutField } from '@picreation/kernel/shared/modelFields'
import { autoV2 } from '@picreation/kernel/shared/models'
import { NEED_KIND, type Need, type Readiness } from '@picreation/kernel/shared/readiness'
import { addTriggers, dropTriggers, hasTrigger } from '@picreation/kernel/shared/triggers'
import * as act from '../actions'
import { api } from '../bridge'
import { useMachines } from '../chrome/settings/Machines'
import { OFFERED } from '../chrome/settings/Models'
import { PLUGIN_STATE } from '../chrome/settings/Plugins'
import { Engine, Text } from '../icons'
import { modelName, pickTier, priceText as modelPriceText, runSeconds, tierName } from '../labels'
import { jump, placeAt } from '../places/places'
import { holds, useStore, type State, type Store } from '../store'
import { blockedTip, FETCHES_AGAIN, Stat, StateBadge, Unavailable, WAITS_AGAIN } from '../ui/labels'
import { Chip, MenuItem, NameChip, NumberField } from './controls'
import { type ModelCheck } from './hooks/useCheck'
import type { SaidCosts } from './prices'
import { CatalogInstall } from './MissingNode'
import { engineAt, placeName, runBlocker } from './ModelPicker'
import {
  knownStepChecks,
  runStepOf,
  stepCheckAnswers,
  stepChecksKey,
  stepsSeconds,
  sumSteps,
  type RunStep,
  type StepsCount,
  type StepsSum,
} from './stepState'

/** Lengths and frame rates offered for a video model that does not say which it takes. */
const DURATIONS = [3, 5, 8, 10]
const FRAME_RATES = [12, 24, 30]

/**
 * The shapes a size is called by: a model's sizes are rounded to multiples of 8 or 64, so one is near its shape
 * rather than on it, as 1344×768 is 7:4 and is 16:9 to whoever picks it.
 */
const RATIOS: readonly (readonly [number, number])[] = [
  [1, 1],
  [4, 3],
  [3, 4],
  [3, 2],
  [2, 3],
  [16, 9],
  [9, 16],
  [21, 9],
]
/**
 * How far off a size may be from a shape and still be called by it: Gemini's 1184×864 is 2.8% off 4:3, and a platform
 * is sent it as 4:3, the nearest ratio it names.
 */
const NEAR = 0.03

const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a)
/** A size's shape, e.g. 16:9: the nearest of RATIOS within NEAR, else its own, reduced. */
export function shapeOf(width: number, height: number): string {
  const off = ([w, h]: readonly [number, number]) => Math.abs((width * h) / (height * w) - 1)
  const near = RATIOS.reduce((a, b) => (off(b) < off(a) ? b : a))
  if (off(near) <= NEAR) return near.join(':')
  return `${width / gcd(width, height)}:${height / gcd(width, height)}`
}

/** The sizes `model` takes, by their shape, or the usual ones when it does not say. */
const sizesOf = (model: BackendModel | undefined) =>
  (model?.limits?.sizes ?? USUAL_SIZES).map((s) => ({ label: shapeOf(s.width, s.height), ...s }))

/** What a chip's menu gets: the recipe's model as its backend has it, how to change the recipe, and how to close. */
interface ItemsProps {
  model: BackendModel | undefined
  recipe: Recipe
  /** Several pictures that differ in what the menu sets: none of its items is theirs. */
  mixed?: boolean
  set(patch: Partial<Recipe>): void
  close(): void
}

/**
 * The 质量 chip's menu: every level of QUALITY_LEVELS, lowest first, as a grid's 质量 axis lists them, each at the
 * model's tier of it with its price where the backend gives one, and greyed as 不支持 where the model has none; then any
 * tier of the model that is no level, by its own name.
 */
export function TierItems({ model, recipe, mixed, set, close }: ItemsProps) {
  if (!model) return null
  const item = (tier: string) => {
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
        {tierName(tier, model)}
        {cost && <span className="quiet-inline">{modelPriceText(cost)}</span>}
      </MenuItem>
    )
  }
  return [
    ...QUALITY_LEVELS.map(({ name }) => {
      const tier = model.tiers.find((t) => levelOf(t, model) === name)
      return tier !== undefined ? (
        item(tier)
      ) : (
        <MenuItem key={name} picked={false} onPick={() => undefined} unsupported={unfitWords.tier(model.name, name)}>
          {name}
        </MenuItem>
      )
    }),
    ...model.tiers.filter((t) => levelOf(t, model) === undefined).map(item),
  ]
}

/**
 * The size chip's menu: each size the model takes, by its shape and its px. A size of the recipe that the model does
 * not list, as an imported recipe's, comes first, picked and greyed as 不支持, so the menu says why a run is refused
 * rather than showing no size picked.
 */
export function SizeItems({ model, recipe, mixed, set, close }: ItemsProps) {
  const sizes = sizesOf(model)
  const off = !mixed && model?.limits?.sizes?.length && !sizes.some((s) => s.width === recipe.width && s.height === recipe.height)
  // Keyed by size: two sizes near one shape, such as 1344×768 and 1280×720, are called by the same.
  return [
    off ? (
      <MenuItem key="off" picked onPick={() => undefined} unsupported={unfitWords.size(model.name, recipe.width, recipe.height)}>
        {shapeOf(recipe.width, recipe.height)}
        <span className="quiet-inline">
          {recipe.width}×{recipe.height}
        </span>
      </MenuItem>
    ) : null,
    ...sizes.map((s) => (
      <MenuItem
        key={`${s.width}×${s.height}`}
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
    )),
    // A model with exact sizes draws only those; another takes any size it can draw.
    !mixed && !model?.limits?.sizes?.length ? <CustomSize key="custom" model={model} recipe={recipe} set={set} /> : null,
  ]
}

/** The least side of a size, in px, as a recipe takes it, and the step sizes are typed in for a model that names no grid. */
const LEAST_SIDE = 64
const SIDE_STEP = 8

/**
 * 自定义 under the size chip's shapes: a width and a height typed in, each sent with Enter or on leaving it, the menu
 * staying open for the other. On multiples of the grid `model` draws on, rounded down, so within what it can draw: its
 * longest side, and its most pixels with the other side as it is, which each field's tip says.
 */
function CustomSize({ model, recipe, set }: Pick<ItemsProps, 'model' | 'recipe' | 'set'>) {
  const side = Math.min(4096, model?.limits?.side ?? 4096)
  const most = model?.limits?.pixels?.max ?? Infinity
  const step = model?.limits?.grid ?? SIDE_STEP
  const least = Math.ceil(LEAST_SIDE / step) * step
  const upTo = (other: number) => Math.min(side, Math.floor(most / other / step) * step)
  // The most a field reaches is the step at or under its limit, as a number typed past the step is rounded down.
  const tip = (max: number) => `可填 ${least}–${least + Math.floor((max - least) / step) * step}，向下取到 ${step} 的倍数`
  const [widest, highest] = [upTo(recipe.height), upTo(recipe.width)]
  return (
    <div className="menu-custom">
      <span>自定义</span>
      <NumberField
        name="宽"
        value={recipe.width}
        min={least}
        max={widest}
        step={step}
        tip={tip(widest)}
        onCommit={(width) => set({ width })}
      />
      <span aria-hidden="true">×</span>
      <NumberField
        name="高"
        value={recipe.height}
        min={least}
        max={highest}
        step={step}
        tip={tip(highest)}
        onCommit={(height) => set({ height })}
      />
    </div>
  )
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
 * The model picked in 对比 among `others` that the last run of picture `id` was refused for (`refusedPick`), with the
 * count that flashes its 对比 control; null without one, or once it is no longer picked.
 */
export function useRefusedPick(store: Store, id: string, others: readonly act.ModelPick[]): State['refusedPick'] {
  const refused = useStore(store, (s) => (s.refusedPick?.id === id ? s.refusedPick : null))
  return refused && others.some((o) => o.model === refused.model && o.tier === refused.tier) ? refused : null
}

/** What a model picked in 对比 that a run was refused for says, after its name in the run's notice. */
export const NEEDS_WORDS = '需要提示词：从对比中去掉它再生成'

/**
 * The 对比 chip's menu: every other model and tier that can make what the recipe makes, each a toggle that adds it to
 * the run, so the recipe is made with each one added too, each into a picture of its own, then shown side by side. One
 * that cannot take the recipe's inputs, or cannot run where it runs, read with the page's Python environments `envs`,
 * cannot be added and says why. The one a run was refused for (`refused`) is marked, saying why.
 */
export function CompareMenu({
  backend,
  envs,
  recipe,
  roles,
  also,
  refused,
  toggle,
}: {
  backend: BackendInfo
  envs: readonly EnvInfo[]
  recipe: Recipe
  roles: Socket[]
  also: act.ModelPick[]
  refused?: act.ModelPick | null
  toggle(pick: act.ModelPick): void
}) {
  // A model several backends offer is listed once, by the entry of the backend it runs on.
  const models = backend.models.filter((m, i, all) => all.findIndex((o) => o.id === m.id) === i && canMake(backend, m.id, recipe.output))
  return models.flatMap((m) => {
    const blocker = inputIssue(backend, m.id, recipe.output, roles) ?? runBlocker(backend, m.id, envs)?.reason ?? null
    return m.tiers.flatMap((tier) => {
      if (m.id === recipe.model && tier === recipe.tier) return []
      const name = modelName(backend, [], { model: m.id, tier, refs: [] })
      const added = also.some((a) => a.model === m.id && a.tier === tier)
      const wants = added && refused?.model === m.id && refused.tier === tier
      const why = blocker ?? (wants ? NEEDS_WORDS : undefined)
      return [
        <button
          key={`${m.id}/${tier}`}
          className={wants ? 'menu-item needs-words' : 'menu-item'}
          role="menuitemcheckbox"
          aria-checked={added}
          aria-label={`同时用 ${name} 生成`}
          aria-disabled={blocker && !added ? 'true' : undefined}
          aria-description={why}
          data-tip={why}
          onClick={blocker && !added ? undefined : () => toggle({ model: m.id, tier })}
        >
          <NameChip name={m.name} chip={pickTier(backend, { model: m.id, tier })} />
          <span className="menu-check">{added ? '✓' : '+'}</span>
        </button>,
      ]
    })
  })
}

/** The trigger words of the recipe's LoRAs: one the description has can be taken out of it, one it lacks put back. */
export function Triggers({ words, prompt, setPrompt }: { words: string[]; prompt: string; setPrompt(prompt: string): void }) {
  if (!words.length) return null
  return (
    <div className="triggers">
      <span>触发词</span>
      {words.map((word) =>
        hasTrigger(prompt, word) ? (
          <span key={word} className="trigger">
            {word}
            <button aria-label={`从提示词移除「${word}」`} data-tip="从提示词移除" onClick={() => setPrompt(dropTriggers(prompt, [word]))}>
              ×
            </button>
          </span>
        ) : (
          <button key={word} className="trigger missing" data-tip="加回提示词" onClick={() => setPrompt(addTriggers(prompt, [word]))}>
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
        随机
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

/**
 * A name that 重命名 beside it, or a double-click on it, turns into a field to rename it in, on a page that may edit;
 * Enter keeps it, Esc does not.
 */
export function Rename({ name, mayEdit, rename }: { name: string; mayEdit: boolean; rename(name: string): void }) {
  const [renaming, setRenaming] = useState(false)
  if (!renaming)
    return mayEdit ? (
      <span className="renamable">
        <span className="name" onDoubleClick={() => setRenaming(true)}>
          {name}
        </span>
        <button className="card2d-icon" aria-label="重命名" data-tip="重命名" onClick={() => setRenaming(true)}>
          <Text />
        </button>
      </span>
    ) : (
      <span className="name">{name}</span>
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

// A model its backend names by an id goes by its workflow's name, as the id means nothing to anyone.
const needName = (need: Need) =>
  need.kind === 'field'
    ? `缺少：${droppedWords(need.title)}`
    : need.kind === 'engine'
      ? `缺少：${need.what}`
      : need.kind !== 'plugin' && need.ref.backend !== undefined
        ? `工作流「${need.ref.title ?? need.ref.name}」`
        : `${NEED_KIND[need.kind]} ${need.kind === 'plugin' ? need.name : need.ref.name}`
/** The short hash A1111 and Civitai show, which tells the user which file is meant. */
const shortHash = (ref: ModelRef) => ref.autov2 ?? (ref.sha256 ? autoV2(ref.sha256) : undefined)

/**
 * The one way forward for a model pictures `ids` lack: the default model in their recipes in its place, named in the
 * tip, as one step to undo (`act.swapModel`), or, for a new picture not made yet, in its recipe by `put`. With no model
 * that can run it stays where it would be, greyed with 未安装, beside the way to the 引擎与平台, where one is set up. Never
 * a download of the model itself, which may be gigabytes for a picture that runs on whatever was set up. Each way first
 * closes the menu it is in (`close`), which would otherwise stay over the place it leads to, or open again by itself
 * once an undo brings the need back.
 */
export function SwapModel({
  store,
  ids,
  put = () => act.swapModel(store, ids),
  close = () => undefined,
}: {
  store: Store
  ids: readonly string[]
  put?: (model: string) => void
  close?: () => void
}) {
  const fallback = useStore(store, act.fallbackModel)
  const name = useStore(store, (s) => s.backend.models.find((m) => m.id === fallback)?.name ?? fallback)
  if (fallback !== '')
    return (
      <button
        className="link"
        data-tip={`换成「${name}」`}
        onClick={() => {
          close()
          put(fallback)
        }}
      >
        换成默认模型
      </button>
    )
  const why = '还没有能生成的模型'
  const tip = blockedTip('uninstalled', why)
  return (
    <span className="need-ways">
      <button type="button" className="link unavailable" aria-disabled="true" aria-description={tip} data-tip={tip}>
        换成默认模型
        <StateBadge state="uninstalled" why={why} icon={<Engine />} />
      </button>
      <button
        className="link"
        onClick={() => {
          close()
          jump(store, placeAt('engine'))
        }}
      >
        去引擎与平台
      </button>
    </span>
  )
}

/**
 * The ways forward for a model `pictures` lack. One only remote machines hold is not missing: it runs on one of them,
 * each offered by its machine's name (the recipe takes the model as those machines name it, `onUse`, and runs it
 * there), before the default model in its place. One nothing offers has only the default model (SwapModel). Each way
 * closes the menu it is in first, as SwapModel's do.
 */
export function ModelWays({
  store,
  need,
  pictures,
  onUse,
  close = () => undefined,
}: {
  store: Store
  need: Need
  pictures: readonly string[]
  onUse(): void
  close?: () => void
}) {
  const backend = useStore(store, (s) => s.backend)
  const remote = 'here' in need && need.here === 'remote' ? need : null
  const { machines } = useMachines(store, remote !== null)
  if (!remote) return <SwapModel store={store} ids={pictures} close={close} />
  /** A remote place by its machine's name, or by its backend's where that machine has two that offer the model. */
  const placeOn = (machine: string, place: string) => {
    const m = machines?.machines.find((x) => x.id === machine)
    return m && remote.machines.filter((r) => r.machine === machine).length === 1 ? m.name : placeName(backend, place).name
  }
  return (
    <span className="need-ways">
      {remote.machines.map(({ machine, backend: place }) => (
        <button
          key={place}
          className="link"
          onClick={() => {
            close()
            onUse()
            void api.runOn(remote.model, place).catch(act.failed)
          }}
        >
          改到 {placeOn(machine, place)} 运行
        </button>
      ))}
      <SwapModel store={store} ids={pictures} close={close} />
    </span>
  )
}

/**
 * The one way forward for a model that backend `backend` here names but does not list, such as a workflow brought in
 * while its engine, node packs or their model files are not set up, or lists as still lacking some: that engine in
 * the 引擎与平台, unfolded where its node packs are, or its plugin's page (`engineAt`). Never a download from the card,
 * nor another model in its place, as the workflow is what the picture is. What a model that is a `file` lacks is another
 * file, had in the 获取模型 of the 模型库. It first closes the menu it is in (`close`), for the reasons SwapModel's ways do.
 */
function EngineWay({
  store,
  backend,
  file,
  close,
}: {
  store: Store
  backend: string | undefined
  file?: boolean | undefined
  close: () => void
}) {
  const plugin = useStore(store, (s) => s.backend.backends.find((b) => b.id === backend)?.plugin)
  const plugins = useStore(store, (s) => s.plugins.plugins)
  const { label, at } = engineAt(plugins, plugin)
  return (
    <button
      className="link"
      onClick={() => {
        close()
        jump(store, file ? OFFERED : at)
      }}
    >
      {file ? '去模型库' : label}
    </button>
  )
}

/**
 * A LoRA or VAE pictures lack: by its ref while no file here answers to it, or by the id their recipes name it by; or
 * the value of a field their model no longer has.
 */
type MissingPart = ({ kind: 'lora' | 'vae' } & ({ ref: ModelRef } | { id: string })) | { kind: 'field'; plugin: string; id: string }

/** `recipe` without `part`; a recipe with no VAE of its own uses the model's. */
function without(recipe: Recipe, part: MissingPart): Recipe {
  if (part.kind === 'field') return { ...recipe, ...withoutField(recipe, part) }
  if ('ref' in part) {
    const refs = recipe.refs.filter((r) => JSON.stringify(r) !== JSON.stringify(part.ref))
    return { ...recipe, refs, ...(part.kind === 'vae' ? { vae: '' } : {}) }
  }
  return part.kind === 'lora'
    ? { ...recipe, loras: recipe.loras.filter((l) => l.id !== part.id) }
    : { ...recipe, vae: recipe.vae === part.id ? '' : recipe.vae }
}

/**
 * The one way forward for a LoRA or VAE pictures `ids` lack: taken out of their recipes, as one step to undo. Never a
 * download, as a missing model gets none (SwapModel), and a LoRA or VAE has no default to put in its place. So is a
 * field's value their model no longer has a field for. A page that may not edit shows it greyed. It first closes the
 * menu it is in (`close`), for the reasons SwapModel's ways do.
 */
export function RemovePart({
  store,
  ids,
  part,
  close = () => undefined,
}: {
  store: Store
  ids: readonly string[]
  part: MissingPart
  close?: () => void
}) {
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const label = part.kind === 'field' ? '移除' : `移除这个 ${NEED_KIND[part.kind]}`
  if (!mayEdit)
    return (
      <Unavailable look="link" reason="viewer" why="不能修改参数">
        {label}
      </Unavailable>
    )
  const remove = () => {
    close()
    const { doc } = store.state
    const changes = ids.flatMap((id) => {
      const recipe = readImage(doc.nodes[id])?.recipe
      return recipe ? [{ id, recipe: without(recipe, part) }] : []
    })
    act.setRecipes(store, changes)
  }
  return (
    <button className="link" {...(part.kind === 'vae' ? { 'data-tip': '改用模型自带的 VAE' } : {})} onClick={remove}>
      {label}
    </button>
  )
}

/**
 * One thing recipes lack, with what gets it: a file a backend here offers, the very one the recipe names, taken into it;
 * a model a backend here names but does not list, or what a model it lists still lacks, its engine set up in the
 * 引擎与平台 (EngineWay); a model nothing here
 * offers, a remote machine that holds it or the default model in its place in `pictures`, those that lack it
 * (ModelWays); a LoRA or VAE, taken out of them (RemovePart), beside a note when this machine has its file but no
 * engine has loaded it; the plugin installed from the catalog, turned back on or allowed to run; the value of a
 * field their model no longer has, taken out of them too.
 */
function NeedRow({
  store,
  need,
  pictures,
  onUse,
  close,
}: {
  store: Store
  need: Need
  pictures: readonly string[]
  onUse: () => void
  /** Closes the menu the row is in, which its ways do before they act (ModelWays, RemovePart). */
  close: () => void
}) {
  const mayAdmin = useStore(store, (s) => holds(s, 'admin'))
  const hash = 'ref' in need ? shortHash(need.ref) : undefined
  // A model its backend names but does not list is set up there, whatever else could stand in for it.
  const engineSet = need.kind === 'model' && need.here === 'none' ? need.ref.backend : undefined
  const tip = need.kind === 'engine' ? need.note : engineSet !== undefined ? '缺少：工作流需要的节点包或模型文件' : hash && `AutoV2 ${hash}`
  const link = (label: string, onClick: () => void) => (
    <button className="link" onClick={onClick}>
      {label}
    </button>
  )
  // Turning a plugin on changes the machine: a page that may not shows where it would be.
  const machineLink = (label: string, onClick: () => void) =>
    mayAdmin ? (
      link(label, onClick)
    ) : (
      <Unavailable look="link" reason="admin">
        {label}
      </Unavailable>
    )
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
    ) : need.kind === 'field' ? (
      <RemovePart store={store} ids={pictures} part={need} close={close} />
    ) : need.kind === 'engine' ? (
      <EngineWay store={store} backend={need.backend} file={need.file} close={close} />
    ) : need.here === 'offered' ? (
      link('使用本机文件', onUse)
    ) : engineSet !== undefined ? (
      <EngineWay store={store} backend={engineSet} close={close} />
    ) : need.kind === 'model' ? (
      <ModelWays store={store} need={need} pictures={pictures} onUse={onUse} close={close} />
    ) : (
      <span className="need-ways">
        {need.here === 'library' && quiet('本机已有，引擎未加载')}
        <RemovePart store={store} ids={pictures} part={{ kind: need.kind, ref: need.ref }} close={close} />
      </span>
    )
  // The hash tells the file apart only for someone comparing it with another tool's, so it waits in the name's tip.
  return (
    <div className="need-row">
      <span {...(tip ? { 'data-tip': tip } : {})}>{needName(need)}</span>
      {action}
    </div>
  )
}

/** A row's key, new once its need changes. */
const needKey = (need: Need, i: number) =>
  `${i}:${needName(need)}:${need.kind === 'plugin' ? need.state : need.kind === 'field' ? need.plugin : need.kind === 'engine' ? need.backend : need.here}`

/**
 * Whether the recipe can run here: 就绪, 检查中 while a plugin starts, or how many things it lacks, each in its menu
 * with what gets it, which `shown` opens from elsewhere too, as a run button that cannot run does; `pictures` are those
 * of the pictures shown that lack a need. Nothing when the recipe names no model, which the bar's status already explains.
 */
export function ReadinessChip({
  store,
  state,
  pictures,
  onUse,
  shown,
}: {
  store: Store
  state: Readiness
  pictures(need: Need): readonly string[]
  onUse: () => void
  shown?: readonly [boolean, (open: boolean) => void]
}) {
  if (!state) return null
  if ('ready' in state || 'checking' in state) {
    return (
      <span
        className={`readiness${'ready' in state ? ' ready' : ''}`}
        data-tip={'ready' in state ? '所需模型和插件均已就绪' : '插件启动中，稍后检查'}
      >
        {'ready' in state ? '就绪' : '检查中'}
      </span>
    )
  }
  return (
    <span className="readiness">
      <Chip label={`缺 ${state.needs.length} 项`} title="缺少的模型和插件" ofRun menuClass="lacks" {...(shown ? { shown } : {})}>
        {(close) =>
          state.needs.map((need, i) => (
            <NeedRow key={needKey(need, i)} store={store} need={need} pictures={pictures(need)} onUse={onUse} close={close} />
          ))
        }
      </Chip>
    </span>
  )
}

/**
 * What a picture's status line shows: its words, whether they are bad news, and for a run, how far it is (0 to 1),
 * about how many seconds are left, and what it is about to cost, or for one waiting, where it is in the queue, each
 * shown as a control of its own. For a run that failed, the words are why, beside a 失败 badge.
 */
export interface StatusLine {
  text: string
  bad: boolean
  failed?: boolean
  progress?: number
  eta?: number
  /** It has run past its estimate with nothing left to say of the time (`RunState.overdue`). */
  late?: true
  cost?: Cost
  /** Nobody knows what the rest of it costs (`RunState.unpriced`). */
  unpriced?: true
  queue?: QueuePlace
}

/**
 * Whether `run` waits rather than makes: in the app's queue, for the person's answer (`RunState.asking`), or handed to a
 * platform that queues it, which says so in the phase the plugin API documents (`Progress.phase`). A waiting run shows no share done and no time left, since
 * the share is the app's estimate from the model's usual time, which has not started.
 */
export const waiting = (run: RunState | undefined): boolean =>
  run?.state === 'queued' || (run?.state === 'running' && (!!run.asking || run.phase === '排队中'))

/** What a run that waits (`waiting`) says: that it is queued, or as the kernel puts it, that it wants an answer. */
export const waitText = (run: RunState | undefined): string => (run?.state === 'running' && run.phase) || '排队中'

/** What a run held after a restart (`RunState.paused`) says: why it waits, and that it goes on only once let go. */
export const PAUSED = '已暂停：上次关闭时未完成，继续后才会运行'

/** Whether running `run`, with `left` of the time its status says, has run past its estimate with none left to tell. */
export const overdue = (run: RunState & { state: 'running' }, left: number | undefined): boolean => left === undefined && !!run.overdue

/** What a run called off says whose engine has not stopped (`RunState.unanswered`), as does the machine it is on. */
export const UNANSWERED = '引擎还没有停止'

/** What a run that has run past its estimate says in place of the time left. */
export const LATE = '比预计久'

/**
 * What a running run is doing, in words: what it waits for to begin (`RunState.waits`); else the edit step it is on (`useRunStep`), when given, as the engine's phase is of
 * that step alone; else the backend's phase, or when it reports none, making or editing the picture.
 */
export const phaseOf = (run: RunState & { state: 'running' }, step?: RunStep): string =>
  run.unanswered
    ? UNANSWERED
    : run.stopping
      ? '正在停止'
      : (run.waits?.why ?? step?.text ?? run.phase ?? (run.kind === 'steps' ? '编辑中' : '生成中'))

/**
 * How many pictures run `run` of a recipe that makes `count` makes, as its ×N says: while it makes them too when edit
 * steps come after; none once it is on a step (`RunState.step`), or for a run of edit steps alone, which make none. Of
 * one held with some of its pictures made, only the others count.
 */
export const madeCount = (run: RunState, asked: number): number | undefined => {
  const count = run.state === 'queued' ? leftOf(run, asked) : asked
  return count > 1 && run.kind !== 'steps' && !(run.state === 'running' && run.step) ? count : undefined
}

/**
 * What a run's state, where it waits and the picture's freshness say, or null when there is nothing to say; a failed
 * run says `failed`, its line naming the edit step it stopped on (`useFailure`), when given. A run of edit steps says
 * the one it is on, and the time all of them have left, by `step` (`useRunStep`), when given.
 */
export function statusOf(
  run: RunState | undefined,
  fresh: Freshness,
  queue?: QueuePlace | null,
  failed?: string,
  step?: RunStep,
): StatusLine | null {
  if (run?.state === 'running' && waiting(run)) return { text: waitText(run), bad: false, ...(run.cost && { cost: run.cost }) }
  if (run?.state === 'running' && run.waits) return { text: run.waits.why, bad: false, ...(run.cost && { cost: run.cost }) }
  if (run?.state === 'running') {
    const left = (step ?? run).etaSeconds
    const eta = left !== undefined && left >= 1 ? { eta: Math.ceil(left) } : overdue(run, left) ? { late: true as const } : {}
    return { text: phaseOf(run, step), bad: false, progress: run.progress, ...eta, ...(run.cost && { cost: run.cost }) }
  }
  if (run?.state === 'queued' && run.paused)
    return { text: PAUSED, bad: false, ...(run.cost && { cost: run.cost }), ...(run.unpriced && { unpriced: true as const }) }
  if (run?.state === 'queued') return { text: '排队中', bad: false, ...(queue && { queue }), ...(run.cost && { cost: run.cost }) }
  // A run the app was closed on did not fail, so it says so in words alone, without the failure's colour and badge.
  if (run?.state === 'failed')
    return run.interrupted ? { text: run.message, bad: false } : { text: failed ?? run.message, bad: true, failed: true }
  if (fresh === 'empty') return { text: '未生成', bad: false }
  const why = staleWhy(fresh)
  return why ? { text: `已改动：${why}`, bad: false } : null
}

/** Where a waiting run is in the queue: its place, the run under way counted first, and about how long until it starts. */
export interface QueuePlace {
  position: number
  startsIn?: number
}

/**
 * Where each waiting run is in `runs`, which list the runs under way first and then those waiting in the order they
 * start. A run waits only for those of its own lane (`RunState.lane`), whose `slots` go at once, and starts once the
 * first of them frees up: the one under way in the time `took` says it has left, each waiting one in the time `took`
 * says its whole run takes. Without a time for any of them, only its place is known, as for a run held by a picture it
 * reads and those behind it in its lane, which wait for a run maybe of another lane.
 */
function queuePlaces(runs: ReadonlyMap<string, RunState>, took: (run: RunState) => number | undefined): Map<string, QueuePlace> {
  const places = new Map<string, QueuePlace>()
  /** Per lane, how many runs came so far, and when each of its slots frees up, while that is known. */
  const lanes = new Map<string | undefined, { position: number; ends: number[] | undefined }>()
  for (const r of runs.values()) {
    // One that waits for the person, not for its turn, has no place, and no run waits for it.
    if (r.state === 'failed' || (r.state === 'queued' ? r.paused : r.asking)) continue
    const lane = lanes.get(r.lane?.id) ?? { position: 0, ends: [] }
    lanes.set(r.lane?.id, lane)
    const position = ++lane.position
    const slots = r.lane?.slots ?? 1
    if (r.state === 'queued' && r.held) lane.ends = undefined
    const { ends } = lane
    if (r.state === 'running') {
      const left = took(r)
      if (left === undefined) lane.ends = undefined
      else ends?.push(left)
      continue
    }
    if (ends === undefined) {
      places.set(r.node, { position })
      continue
    }
    // It takes the slot that frees up first, or a free one.
    const free = ends.length < slots ? ends.length : ends.indexOf(Math.min(...ends))
    const startsIn = ends[free] ?? 0
    places.set(r.node, { position, startsIn })
    const time = took(r)
    if (time === undefined) lane.ends = undefined
    else ends[free] = startsIn + time
  }
  return places
}

const times = (n: number | undefined, by: number) => (n === undefined ? undefined : n * by)

/** No edit step's name, for working out times alone. */
const UNNAMED: ReadonlyMap<string, Contribution<'editSteps'>> = new Map()

/**
 * The waiting runs' places in the store's last state. Every card and the inspector look on each change of the store,
 * progress broadcasts several times a second among them, so the queue is worked out once per runs, document, backends
 * and step checks answered rather than once per card.
 */
let placed: {
  runs: State['runs']
  doc: State['doc']
  backend: State['backend']
  plugins: object
  answers: number
  places: Map<string, QueuePlace>
} | null = null

function placesIn(state: State): Map<string, QueuePlace> {
  const { runs, doc, backend } = state
  const plugins = state.contributions.entries
  const answers = stepCheckAnswers()
  if (
    placed?.runs !== runs ||
    placed.doc !== doc ||
    placed.backend !== backend ||
    placed.plugins !== plugins ||
    placed.answers !== answers
  ) {
    const time = timer(backend, doc)
    // A whole run: its pictures, all of them, and the edit steps it comes to after, as their last check times them.
    const took = (r: RunState) => {
      const p = readImage(doc.nodes[r.node])
      const picture = p?.recipe ? time(p.recipe) : undefined
      const links = p ? stepChain(p) : []
      const checks = p && links.length ? knownStepChecks(plugins, r.node, stepChecksKey(p, state)) : undefined
      const same = !!p && remakesSame(doc, r.node)
      if (r.state === 'running')
        return (
          runStepOf(links, r, UNNAMED, checks ?? new Map<string, StepCheck>(), same)?.etaSeconds ??
          r.etaSeconds ??
          times(picture, 1 - r.progress)
        )
      if (r.state !== 'queued') return undefined
      const made = r.kind === 'steps' ? 0 : picture
      const steps = stepsSeconds(links, r.kind, same, checks)
      return made === undefined || steps === undefined ? undefined : made + steps
    }
    placed = { runs, doc, backend, plugins, answers, places: queuePlaces(runs, took) }
  }
  return placed.places
}

/** When a waiting run starts, as its card and its status say it: in about so many seconds, or once the one before it ends. */
export const startsInText = (seconds: number): string => (seconds >= 1 ? `约 ${Math.ceil(seconds)} 秒后` : '即将')

/** Where picture `id`'s run waits, each run's time as its picture's recipe is declared to take. */
export function useQueuePlace(store: Store, id: string): QueuePlace | null {
  // Two numbers rather than one object, which would be new on every look and draw the card again each time.
  const position = useStore(store, (s) => placesIn(s).get(id)?.position)
  const startsIn = useStore(store, (s) => {
    const wait = placesIn(s).get(id)?.startsIn
    return wait === undefined ? undefined : Math.ceil(wait)
  })
  if (position === undefined) return null
  return startsIn === undefined ? { position } : { position, startsIn }
}

/** Why a picture's result no longer matches it, as its 已改动 badge and the inspector say; null while it matches. */
export function staleWhy(fresh: Freshness): string | null {
  if (fresh === 'stale-both') return '提示词、参数和输入已更改'
  if (fresh === 'stale-recipe') return '提示词或参数已更改'
  if (fresh === 'stale-inputs') return '输入图片已更改'
  return null
}

/** About how long a run takes and what it costs. */
export interface Estimated {
  seconds?: number
  costs: Cost[]
  /** Part of it is at a price nobody knows, which `costs` leaves out. */
  unpriced?: boolean
}

/** The same of a run of pictures, as a button that starts it draws it, with what of that its press sends. */
export interface RunCost extends Estimated {
  unpriced: boolean
  said: SaidCosts
}

/**
 * What the backends' checks say a run takes and costs, summed over the models it makes the recipe with, `counts` of each,
 * on the backend each runs on. A run of several makes each with a request of its own, one after another, so it takes and
 * costs that many times one.
 */
export function checked(checks: readonly Pick<ModelCheck, 'result'>[], counts: readonly number[]): Estimated {
  const fine = checks.flatMap(({ result }, i) => (result.ok ? [{ ...result, count: counts[i] ?? 0 }] : []))
  const timed = fine.flatMap(({ seconds, count }) => (seconds === undefined ? [] : [seconds * count]))
  return {
    ...(timed.length ? { seconds: timed.reduce((a, b) => a + b, 0) } : {}),
    costs: sumCosts(fine.flatMap(({ cost, count }) => (cost ? [{ ...cost, amount: cost.amount * count }] : []))),
  }
}

/** `costs`, with 价格未知 beside them for what they leave out as nobody knows its price; empty for nothing. */
export const amounts = (costs: readonly Cost[], unpriced: boolean): string =>
  [...costs.map(money), ...(unpriced ? ['价格未知'] : [])].join(' + ')

/** What the 继续 of `run`, which is held, says that it costs; empty while it names no price. */
export const heldCost = (run: RunState | undefined): string =>
  run?.state === 'queued' ? amounts(run.cost ? [run.cost] : [], run.unpriced ?? false) : ''

/** About how long a run takes, as it reads beside its button. */
export const aboutSeconds = (seconds: number): string => `约 ${Math.max(1, Math.round(seconds))} 秒`

/** What a run of edit steps takes and costs. */
export interface StepsPrice extends Estimated, Pick<StepsCount, 'places'> {
  /** Nothing it runs on is paid for: neither a platform nor a machine rented by the time. */
  free: boolean
  /** What the server's owner charges for an hour of its GPU, when it runs there for a member. */
  rate: Cost | null
}

/**
 * What running steps checked as `checks` takes and costs, a step they do not time adding nothing. Null with none, and
 * where one is not weighed: its check has not come yet, or says that it cannot run, which says nothing of what it costs.
 */
export function useStepsPrice(store: Store, steps: readonly (StepCheck | undefined)[]): StepsPrice | null {
  const info = useStore(store, (s) => s.backend)
  const charged = useStore(store, (s) => (s.server?.role === 'member' ? (s.serverState?.rate ?? null) : null))
  const checks = steps.filter((c) => c !== undefined && c.blocker === undefined) as StepCheck[]
  if (!checks.length || checks.length < steps.length) return null
  // A check names each backend by the name people know it by.
  const at = checks.flatMap((c) => c.runs ?? []).map((r) => info.backends.find((b) => b.name === r.backend))
  const timed = checks.flatMap((c) => c.seconds ?? [])
  return {
    ...(timed.length ? { seconds: timed.reduce((a, b) => a + b, 0) } : {}),
    ...sumSteps(checks),
    places: stepsShown(checks),
    free: at.every((b) => b !== undefined && !b.cloud && !b.billed),
    rate: at.some((b) => b?.machine === SERVER_MACHINE) ? charged : null,
  }
}

/** Whether a run at `price` costs nobody anything, for all that is known of it. */
export const costless = ({ costs, unpriced, free, rate }: StepsPrice): boolean => free && !costs.length && !unpriced && !rate

/** The price of a run of edit steps in a few characters. */
export const priceText = ({ costs, unpriced = false, free, rate }: StepsPrice): string =>
  amounts(costs, unpriced) || (rate ? `${money(rate)}/显卡小时` : free ? '免费' : '价格未知')

/** The same with the time it takes, as the tip of its button says it, where the button itself may not have the room. */
export const priceTip = (price: StepsPrice): string =>
  `预计${[...(price.seconds === undefined ? [] : [aboutSeconds(price.seconds)]), priceText(price)].join('，')}`

/**
 * What a run takes and costs, in the inspector's foot: the time, when known, and the cost, 免费 when the run is `free`,
 * or 价格未知 when it is neither priced nor free, as at a platform that names no price, each a label over its value. The
 * time has no bar: no length of run is full, so a bar would have no scale to read it by.
 */
export function Estimate({ estimate, free, rate = null }: { estimate: Estimated | null; free: boolean; rate?: Cost | null }) {
  if (!estimate) return null
  const { seconds, costs, unpriced = false } = estimate
  return (
    <span className="run-estimate">
      {seconds !== undefined && (
        <Stat label="预计用时" mono>
          {aboutSeconds(seconds)}
        </Stat>
      )}
      {costs.length > 0 ? (
        <Stat label="预计花费" mono>
          {amounts(costs, unpriced)}
        </Stat>
      ) : (
        // A run charged by the hour has its rate told, without a time to weigh it by.
        (unpriced || !rate) && <Stat label="预计花费">{free && !unpriced ? '免费' : '价格未知'}</Stat>
      )}
      {rate && (
        <Stat label="显卡费率" mono>
          {money(rate)}/显卡小时
        </Stat>
      )}
    </span>
  )
}

/**
 * What the owner of the server a member uses charges for an hour of its GPU, while one of `models` runs on the server's
 * engines, as a member's estimate shows it beside what a run costs: null for anyone else, for a run elsewhere, as on
 * the member's own platforms, and while the server is free.
 */
export function useServerRate(store: Store, models: readonly string[]): Cost | null {
  const rate = useStore(store, (s) => (s.server?.role === 'member' ? (s.serverState?.rate ?? null) : null))
  const info = useStore(store, (s) => s.backend)
  const there = models.some((model) => info.backends.find((b) => b.id === placeOf(info, model))?.machine === SERVER_MACHINE)
  return there ? rate : null
}

/**
 * Whether a run with each of `models` costs nothing: each runs on this machine or on one not paid for by the time. A
 * run on a platform is never called free, as a platform that names no price may still charge.
 */
export function runsFree(info: BackendInfo, models: readonly string[]): boolean {
  return models.every((model) => {
    const at = info.backends.find((b) => b.id === placeOf(info, model))
    return at !== undefined && !at.cloud && !at.billed
  })
}

/**
 * Whether a picture `model` makes may be charged for, as a run asks before each (`Pricing.priced`): it runs on a
 * platform, or where it has a price.
 */
export function mayCharge(info: BackendInfo, model: string): boolean {
  const at = placeOf(info, model)
  const cloud = info.backends.find((b) => b.id === at)?.cloud
  return !!cloud || !!info.models.find((m) => m.id === model && m.backend === at)?.prices?.length
}

/** Whether a run with `model`, whose check told `cost`, goes at a price nobody knows: none was told where it is not free. */
export const unpricedRun = (info: BackendInfo, model: string, cost: Cost | undefined): boolean => !cost && !runsFree(info, [model])

/** The word for running again what failed as `run`; what its platform made and charged for already is no retry. */
const againLabel = (run: Extract<RunState, { state: 'failed' }>): string => (run.code === 'expired' ? '重新生成' : '重试')

/**
 * What the button says that runs failed run `run` again: the price it stopped on, where it did, else its word, or
 * `word`, with what that costs together (`useAgainCosts`).
 */
export const againWords = (run: Extract<RunState, { state: 'failed' }>, sum?: StepsSum, word = againLabel(run)): string =>
  run.retry ? offerWords(run.retry) : [word, sum && amounts(sum.costs, sum.unpriced)].filter(Boolean).join(' · ')

/** Whether `lost`, a job its platform still has, is done there: it is fetched then, and else waited for again. */
export const isDone = (lost: Pick<OpenRequest, 'unfetched' | 'empty'>): boolean => !!lost.unfetched || !!lost.empty
/** The word for having it. */
export const waitLabel = (lost: Pick<OpenRequest, 'unfetched' | 'empty'>): string => (isDone(lost) ? '取回结果' : '重新连接')
export const waitTip = (lost: Pick<OpenRequest, 'unfetched' | 'empty' | 'outdated'>): string =>
  `${isDone(lost) ? FETCHES_AGAIN : WAITS_AGAIN}${lost.outdated ? '，结果按提交时的提示词生成' : ''}`
/** Why neither can be done while its platform's plugin is off. */
export const awayTip = ({ platform }: OpenRequest): string => `「${platform ?? '平台'}」插件没有在运行`

/** The button that does it, of class `look`. */
export const WaitAgain = ({ lost, look }: { lost: OpenRequest; look: string }) =>
  lost.away ? (
    <Unavailable look={look} reason="off" why={awayTip(lost)}>
      {waitLabel(lost)}
    </Unavailable>
  ) : (
    <button className={look} data-tip={waitTip(lost)} onClick={() => void api.reconnect(lost.id).catch(act.failed)}>
      {waitLabel(lost)}
    </button>
  )

/**
 * The run button's word for the picture's state. One that matches its result is made again into more results beside
 * the ones it has, so it says it adds and how many of `recipe`'s pictures or clips (再生成 N 张, 再生成 N 段): 重新生成
 * there read as throwing the result away.
 */
export function runLabel(run: RunState | undefined, fresh: Freshness, recipe: Pick<Recipe, 'count' | 'output'>): string {
  // A failure of the edit steps is retried on its own (Failed); this button makes the picture again. A run the app was
  // closed on did not fail, so making it again is no retry, unless some of its pictures are there and the button makes
  // the others (`leftOf`); nor is it one of a task on Google Colab (`onColab`).
  if (run?.state === 'failed' && run.kind === 'generate' && run.interrupted && leftOf(run, recipe.count) === recipe.count) return '重新生成'
  if (run?.state === 'failed' && run.kind === 'generate' && !onColab(run)) return againLabel(run)
  if (fresh === 'empty') return '生成'
  if (isStale(fresh)) return '重新生成'
  return `再生成 ${recipe.count} ${recipe.output === 'video' ? '段' : '张'}`
}

/**
 * How long a run of `recipe` takes on the backend its model runs on, as that backend declares it, or as the runs of it in
 * `doc` took. Unknown while it cannot run.
 */
export const usualSeconds = (info: BackendInfo, doc: ProjectDocument, recipe: Recipe): number | undefined =>
  runBlocker(info, recipe.model) ? undefined : timer(info, doc)(recipe)

/**
 * How long a run of a recipe takes, as `usualSeconds` says, for many recipes at once: the project's results are gathered
 * once, and each model's usual time worked out once.
 */
function timer(info: BackendInfo, doc: ProjectDocument): (recipe: Recipe) => number | undefined {
  let results: Result[] | undefined
  const each = new Map<string, number | undefined>()
  return (recipe) => {
    if (!each.has(recipe.model)) {
      const model = info.models.find((m) => m.id === recipe.model)
      results ??= Object.values(doc.nodes).flatMap((node) => readImage(node)?.results ?? [])
      each.set(recipe.model, model && !runBlocker(info, recipe.model) ? runSeconds(model, results) : undefined)
    }
    return times(each.get(recipe.model), recipe.count)
  }
}
