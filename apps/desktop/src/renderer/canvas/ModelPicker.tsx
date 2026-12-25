/**
 * Choosing a recipe's model and where it runs. The model picker lists each model once, however many backends offer it,
 * with what it can do and where it can run; the ones that cannot run now are folded away, each with its reason. The
 * place chooser lists every backend that offers a model, with what a run costs there and about how long it takes, and
 * on this machine or a remote one whether the model fits that graphics card. A remote machine's places say how its
 * connection stands; one not connected cannot be chosen until it is. A model several backends offer asks the first
 * time it is used, and keeps the answer; one with a single backend uses it without asking. A run never moves to
 * another backend on its own: when the chosen one cannot run, the run button says why.
 */
import type { ProjectDocument } from '@picreation/core'
import { useEffect, useState, type KeyboardEvent, type ReactNode } from 'react'
import { thumbUrl, type BackendInfo, type BackendModel, type EnvInfo, type GpuState, type PluginInfo } from '@picreation/kernel/shared/api'
import { gb } from '@picreation/kernel/shared/gpu'
import {
  canMake,
  fitRecipe,
  inputIssue,
  placeOf,
  placesOf,
  readImage,
  type Recipe,
  type Socket,
} from '@picreation/kernel/shared/image'
import { stillOf } from '@picreation/kernel/shared/media'
import { SERVER_MACHINE } from '@picreation/kernel/shared/calls/machines'
import { entryOf, type LibraryEntry } from '@picreation/kernel/shared/models'
import { isFile } from '@picreation/kernel/shared/readiness'
import {
  engineState,
  disconnectedMachine,
  keyAction,
  keyed,
  keyReason,
  modelUnreached,
  placeBlocker as standing,
  placesBlocker,
  unfitWhy,
  unreached,
  type Blocker,
} from '@picreation/kernel/shared/standing'
import * as act from '../actions'
import { api } from '../bridge'
import { machineCard } from '../chrome/settings/MachineBilling'
import { awayReason, MachineChip, RateChip, useMachines } from '../chrome/settings/Machines'
import { Again, Clock, Download, Engine, IconButton, Key, Link, Lock, Models, Off, Spark } from '../icons'
import { capabilityTags, FAMILIES, modelTitle, OWN_MACHINE, priceText, runSeconds } from '../labels'
import { holds, useStore, type State, type Store } from '../store'
import { jump, placeAt, type Where } from '../places/places'
import { useCheck } from './hooks/useCheck'
import { SearchField } from '../ui/inputs'
import { BLOCKED, blockedTip, Chip, Stat, StateBadge } from '../ui/labels'
import { Meter } from '../ui/meters'

/**
 * Why a run cannot go now, as its tip says it (`blockedTip` where a state of the app's set names it), what a blocked run
 * button says in its estimate's place (`label`), and what fixes it: a credential to fill in, an engine or platform to
 * set up, another backend, or another model or value of the recipe, or the default model in its place, which the run
 * button's menu offers (`swap`), as for a workflow its server's owner declined, or the highest 质量 of the model, for
 * one it has none of (`tier`), offered there too; or nothing the person does, as for one that waits for the owner
 * (`wait`).
 */
export interface PlaceBlocker {
  reason: string
  label: string
  fix: 'choose' | 'key' | 'engine' | 'model' | 'swap' | 'tier' | 'wait'
  /** The plugin whose credential or engine it is. */
  plugin?: string
  /**
   * For a workflow whose engine is not there to run it (`engineBlocker`), that engine's state and the clause that names
   * it: only that engine runs the workflow, so its card is the one way forward, never a start on another (`startsFrom`).
   */
  engine?: { state: 'disconnected' | 'uninstalled' | 'stopped'; why: string }
  /** For a workflow whose engine is on a remote machine (`engineBlocker`), that machine, whose card is the way forward. */
  machine?: string
}

const CHOOSE = '选择位置'

const FIX: Record<Blocker['state'], PlaceBlocker['fix']> = {
  disconnected: 'engine',
  uninstalled: 'engine',
  stopped: 'engine',
  key: 'key',
  elsewhere: 'choose',
  pending: 'wait',
  denied: 'swap',
  unsupported: 'model',
}

/** Why `model` cannot run on `backend` now (`standing`'s `placeBlocker`), as a run button and its tip say it; null when it can. */
function placeBlocker(info: BackendInfo, envs: readonly EnvInfo[], model: string, backend: string): PlaceBlocker | null {
  const b = standing(info, envs, model, backend)
  if (!b) return null
  if (b.state === 'elsewhere') return { reason: b.why, label: CHOOSE, fix: 'choose' }
  const state = b.refused ? 'invalidKey' : b.state
  return {
    reason: blockedTip(state, b.why),
    label: BLOCKED[state],
    fix: FIX[b.state],
    ...(b.plugin === undefined ? {} : { plugin: b.plugin }),
    ...(b.machine === undefined ? {} : { machine: b.machine }),
  }
}

/** Why `model` wants a key wherever it is offered, as on a platform alone that has none; undefined where one place runs it without. */
export function keyWanted(info: BackendInfo, model: string): string | undefined {
  const wants = placesOf(info, model).map((id) => {
    const b = info.backends.find((x) => x.id === id)
    return b && keyReason(b)
  })
  return wants.length && wants.every(Boolean) ? wants[0] : undefined
}

/** What a place says of a platform the last check of its key did not reach, which a run still tries; undefined otherwise. */
function unreachedTip(info: BackendInfo, backend: string): string | undefined {
  const why = unreached(info, backend)
  return why && blockedTip('disconnected', why)
}

/**
 * Why a recipe of `model` cannot run now for where it runs: no backend chosen while several offer it, or only a billed
 * one does (`resolvePlace`), or the chosen one cannot run it. Null when it can, and when no backend offers the model,
 * which the recipe's readiness explains: a place once chosen for it gives nothing to choose among. `envs`, the page's
 * Python environments, tell an engine of its machine being installed, or not installed, from one not running, as the
 * model picker says it; whether a run is blocked, and its fix, do not depend on them, so a caller asking only that
 * leaves them out.
 */
export function runBlocker(info: BackendInfo, model: string, envs: readonly EnvInfo[] = []): PlaceBlocker | null {
  if (!model || info.starting || !placesOf(info, model).length) return null
  const at = placeOf(info, model)
  if (at !== undefined) {
    const offered = info.models.filter((m) => m.id === model)
    const unfit = offered.find((m) => m.backend === at)?.unfit
    // Chosen to run where it does not fit, one that another place can run asks for that place, not for another model.
    if (unfit !== undefined && offered.some((m) => m.unfit === undefined))
      return { reason: unfitWhy(unfit, true), label: CHOOSE, fix: 'choose' }
    return placeBlocker(info, envs, model, at)
  }
  return { reason: '未选择运行位置', label: CHOOSE, fix: 'choose' }
}

/**
 * Where the engine of `plugin` is seen to, and what a link there says: its card in 引擎与平台, or, once the plugin is off
 * after its crashes, its page in 插件, the only place it is started again from.
 */
export const engineAt = (plugins: readonly PluginInfo[], plugin: string | undefined): { label: string; at: Where } =>
  plugins.some((p) => p.id === plugin && p.state === 'struck')
    ? { label: '去插件', at: placeAt('plugins', plugin) }
    : { label: '去引擎与平台', at: placeAt('engine', plugin) }

/** What the owner does to an engine in each state a workflow's badge says (`engineBlocker`), as a member is told. */
const OWNER_DOES = { disconnected: '连接', uninstalled: '安装', stopped: '启动' } as const

function engineWay(manages: boolean, machine: string | undefined, plugin: string): Pick<PlaceBlocker, 'fix' | 'machine' | 'plugin'> {
  if (!manages) return { fix: 'wait' }
  return machine === undefined ? { fix: 'engine', plugin } : { fix: 'engine', machine }
}

/**
 * Why a workflow cannot run while the engine it was made for does not offer it, as a ComfyUI workflow dropped before
 * ComfyUI runs here: nothing runs the recipe's model, and the recipe names it by that engine's backend (`ModelRef`'s
 * `backend`), so the badge says the engine's state and the tip names the engine, 「未连接：这个工作流需要 ComfyUI」. It is
 * 未连接 where its plugin keeps an address the person gave, as for a ComfyUI of their own, or the engine has nothing to
 * install; 未安装 where it is not installed yet; 未启动 where it is and does not run. While it is under way, it says what
 * it is doing as its card does, in `placeBlocker`'s words: 「未安装：「ComfyUI」正在安装」 while it installs, a Python
 * environment it is built on included, and 「未启动：「ComfyUI」正在启动」 while it starts, busy starting its engine
 * included. One whose plugin is off after its crashes says so, as its way is the plugin's page (`engineAt`). An engine on
 * a remote machine is there as its machine is, so it is never 未安装 here: it reads 未启动, its
 * name naming the machine, 「未启动：这个工作流需要 ComfyUI（工作站）」, or 「未启动：「ComfyUI（工作站）」正在安装」 while a
 * build of it downloads there, as `placeBlocker` says, and its way is the machine's card, not the card of this
 * machine's engine of the same plugin. A page that does not manage the engines (`admin`), as a member's on a
 * server, has nothing to go to: its badge says the same, and its tip, unless the engine is under way, that the owner
 * sees to it, 「未安装：这个工作流需要 ComfyUI，请所有者安装」. Null for any other recipe, while the engine runs, when
 * what the workflow lacks there is its readiness's to say, and while the backends are still found, when nothing tells
 * yet whether one runs it.
 */
export function engineBlocker(
  state: Pick<State, 'backend' | 'plugins' | 'envs' | 'principal'>,
  recipe: Pick<Recipe, 'model' | 'refs'>,
): PlaceBlocker | null {
  const info = state.backend
  if (!recipe.model || placesOf(info, recipe.model).length) return null
  const ref = recipe.refs.find((r) => r.kind === 'model' && r.name === recipe.model && r.backend !== undefined)
  const b = ref && info.backends.find((x) => x.id === ref.backend)
  if (!b || b.cloud || b.ready || (info.starting && !b.machineOffline)) return null
  // The remote machine it is on; none for one on the page's own machine, the server's own engines on a server's page.
  const machine = b.machine === SERVER_MACHINE ? undefined : b.machine
  const manages = holds(state, 'admin')
  if (b.machineOffline) {
    const engine = { state: 'disconnected' as const, why: disconnectedMachine(b) }
    return { reason: blockedTip(engine.state, engine.why), label: BLOCKED[engine.state], ...engineWay(manages, machine, b.plugin), engine }
  }
  const plugin = state.plugins.plugins.find((p) => p.id === b.plugin)
  const addressed = plugin?.credentials.some((c) => c.type === 'text' && c.saved)
  // The page's Python environments are its own machine's, as 引擎与平台 reads them.
  const now = engineState(b, machine === undefined ? state.envs.filter((e) => e.plugin === b.plugin) : [])
  const settled =
    machine !== undefined ? 'stopped' : addressed || now === 'unset' ? 'disconnected' : now === 'absent' ? 'uninstalled' : 'stopped'
  const engine: NonNullable<PlaceBlocker['engine']> =
    machine === undefined && plugin?.state === 'struck'
      ? { state: 'stopped', why: `「${b.name}」多次崩溃，已停止运行${manages ? '' : '，请所有者启动'}` }
      : now === 'starting'
        ? { state: 'stopped', why: `「${b.name}」正在启动` }
        : now === 'installing'
          ? { state: machine === undefined ? 'uninstalled' : 'stopped', why: `「${b.name}」正在安装` }
          : { state: settled, why: `这个工作流需要 ${b.name}${manages ? '' : `，请所有者${OWNER_DOES[settled]}`}` }
  return { reason: blockedTip(engine.state, engine.why), label: BLOCKED[engine.state], ...engineWay(manages, machine, b.plugin), engine }
}

/** Whether `model` asks where it runs before it is used: it is offered, but where it runs is not settled (`placeOf`). */
const asksWhere = (info: BackendInfo, model: string): boolean => placeOf(info, model) === undefined && placesOf(info, model).length > 0

/**
 * Where `backend` runs, as a chip says it: 云端 for a platform, 服务器 for a server's own engines, which run neither on
 * the page's computer nor on a remote machine of the person's, 远程 for such a machine, else 本机.
 */
function placeKind(info: Pick<BackendInfo, 'backends'>, backend: string): string {
  const b = info.backends.find((x) => x.id === backend)
  if (b?.cloud) return '云端'
  if (b?.machine === undefined) return '本机'
  return b.machine === SERVER_MACHINE ? OWN_MACHINE.server.name : '远程'
}

/** The name `backend` is shown by, and whether it is a platform over the network. */
export function placeName(info: Pick<BackendInfo, 'backends'>, backend: string): { name: string; cloud: boolean } {
  const b = info.backends.find((x) => x.id === backend)
  return { name: b?.name ?? backend, cloud: !!b?.cloud }
}

/** One model as the picker lists it. */
interface Row {
  model: BackendModel
  places: string[]
  /** What has to be repaired after choosing this model. It warns, without making the model unpickable. */
  inputIssue: string | null
  /** Picking it would drop the recipe's LoRAs, which its backend does not offer for it. */
  drops: boolean
}

/**
 * Why a row's model cannot run now, as a state of the app's set and why, with the plugin whose engine or key it is;
 * `lacking` when its backend lists things it still lacks, `why` being the first, or, for a file, whose parts no engine
 * is set up with, all of them and where to get them.
 */
interface RowBlocker {
  state: 'unsupported' | 'uninstalled' | 'stopped' | 'key' | 'invalidKey' | 'pending' | 'denied' | 'disconnected' | 'lacking'
  why: string
  plugin?: string
  machine?: string
}

/**
 * Why `row`'s model cannot run now: where it runs or, not settled yet, every backend that offers it cannot run it
 * (`placesBlocker`), or its backend lists things it still lacks, set up in that engine; null when it can. A model
 * whose inputs need repair remains selectable, so people can switch first and repair the preserved lines afterwards.
 */
function rowBlocker(info: BackendInfo, envs: readonly EnvInfo[], row: Row): RowBlocker | null {
  const b = placesBlocker(info, envs, row.model.id)
  // A key the platform refused reads as its card says it, 密钥无效, not as one never given.
  if (b) return { ...b, state: b.state === 'elsewhere' ? 'unsupported' : b.refused ? 'invalidKey' : b.state }
  const [first] = row.model.lacking ?? []
  if (first === undefined) return null
  if (isFile(row.model) && row.model.note) return { state: 'lacking', why: row.model.note }
  const plugin = info.backends.find((x) => x.id === row.model.backend)?.plugin
  return { state: 'lacking', why: `缺少：${first}`, ...(plugin === undefined ? {} : { plugin }) }
}

/** The models that can make what `recipe` makes, each once, as `info` lists them: its entry where it runs first. */
export function recipeRows(info: BackendInfo, recipe: Recipe, roles: readonly Socket[]): Row[] {
  const seen = new Set<string>()
  return info.models.flatMap((model) => {
    if (seen.has(model.id) || !canMake(info, model.id, recipe.output)) return []
    seen.add(model.id)
    // The same fitting a pick does, so the row says exactly when picking it drops a LoRA.
    const drops = fitRecipe({ ...recipe, model: model.id }, info).loras.length < recipe.loras.length
    return [{ model, places: placesOf(info, model.id), inputIssue: inputIssue(info, model.id, recipe.output, roles), drops }]
  })
}

/** The models that can do engine task `task`, as an edit step's model field asks, each once, as `info` lists them. */
export function taskRows(info: BackendInfo, task: string): Row[] {
  const seen = new Set<string>()
  return info.models.flatMap((model) => {
    if (seen.has(model.id) || !model.capabilities.includes(task)) return []
    seen.add(model.id)
    return [{ model, places: placesOf(info, model.id), inputIssue: null, drops: false }]
  })
}

/**
 * The group a model is listed under: 视频 for one that makes videos, else its base-model family, else 云端 for a
 * platform's, as a platform names none. What a plugin's own model goes by, as LaMa does, is a name of no family.
 */
function groupOf(info: BackendInfo, m: BackendModel): string {
  if (m.capabilities.some((c) => c === 'text-to-video' || c === 'image-to-video')) return '视频'
  const family = FAMILIES[m.family ?? '']
  if (family) return family
  return placeName(info, m.backend).cloud ? '云端' : '其他'
}

/** The models the person marked as favourites in the 模型库, which go by the same ids as the backends' models. */
function useFavourites(): Set<string> {
  const [ids, setIds] = useState<Set<string>>(new Set())
  useEffect(() => {
    let live = true
    api.queryModels({ facets: { favourite: ['yes'] }, limit: 1000 }).then((page) => {
      if (live) setIds(new Set(page.models.map((l) => l.id)))
    }, act.failed)
    return () => {
      live = false
    }
    // Asked once as the picker opens: favourites change in the 模型库, not while it is open.
  }, [])
  return ids
}

/** How many models 最近 shows. */
const RECENT = 4

/**
 * The model picker: a search field, where Enter takes the first match, then 最近 and 收藏, then every model of `listed`
 * by its group, each group under its name while there are several; with `auto`, 自动 before them, which leaves the
 * model to the backend that runs. `pick` takes a model that can run, or '' for 自动; `onKeys` opens what fixes one
 * that cannot, its plugin's engine or platform, or with '' 引擎与平台 itself, which a list with none that can run
 * offers as its one way on. `envs` tell an engine not installed from one not running.
 */
function ModelPicker({
  doc,
  info,
  envs,
  listed,
  picked,
  auto,
  pick,
  onKeys,
  onMachine,
}: {
  doc: ProjectDocument
  info: BackendInfo
  envs: readonly EnvInfo[]
  listed: Row[]
  picked: string
  auto: boolean
  pick(model: string): void
  onKeys(plugin: string): void
  onMachine(machine: string): void
}) {
  const [query, setQuery] = useState('')
  const [all, setAll] = useState(false)
  const favourites = useFavourites()
  const results = Object.values(doc.nodes).flatMap((node) => readImage(node)?.results ?? [])
  const blockers = new Map(listed.map((r) => [r.model.id, rowBlocker(info, envs, r)]))
  const blocked = (r: Row) => !!blockers.get(r.model.id)
  // The model picked stays in sight, so the picker always shows what is picked.
  const shown = listed.filter((r) => all || !blocked(r) || r.model.id === picked)
  const hidden = listed.length - shown.length
  const words = query.trim().toLowerCase()
  // A search looks through the models that cannot run too, greyed with their state: 没有找到 would say one is not there.
  const hits = (words ? listed : shown).filter((r) => `${r.model.id}\n${r.model.name}`.toLowerCase().includes(words))
  const newest = results
    .flatMap((r) => (r.made ? [{ model: r.made.recipe.model, at: r.made.at ?? 0, still: stillOf(r) }] : []))
    .sort((a, b) => b.at - a.at)
  const thumb = (model: string) => newest.find((r) => r.model === model)?.still
  const recent = [...new Set(newest.map((r) => r.model))].flatMap((id) => shown.filter((r) => r.model.id === id)).slice(0, RECENT)
  // Each model is listed once, in the first group it belongs to: a list that repeats the one picked reads as two models.
  const favoured = shown.filter((r) => favourites.has(r.model.id) && !recent.includes(r))
  const rest = shown.filter((r) => !recent.includes(r) && !favoured.includes(r))
  const groups = (
    words
      ? [['', hits] as [string, Row[]]]
      : [
          ['最近', recent] as [string, Row[]],
          ['收藏', favoured] as [string, Row[]],
          ...[...new Set(rest.map((r) => groupOf(info, r.model)))].map((g): [string, Row[]] => [
            g,
            rest.filter((r) => groupOf(info, r.model) === g),
          ]),
        ]
  ).filter(([, list]) => list.length > 0)
  // A heading over the only group names nothing the list does not already show.
  const headed = groups.length > 1
  const enter = (e: KeyboardEvent) => {
    const top = hits.find((r) => !blocked(r))
    if (e.key !== 'Enter' || e.nativeEvent.isComposing || !top) return
    e.preventDefault()
    pick(top.model.id)
  }
  return (
    <div className="picker">
      <div onKeyDown={enter}>
        <SearchField value={query} label="搜索模型" placeholder="搜索模型，回车选第一个" onChange={setQuery} />
      </div>
      {auto && !words && (
        <button className="menu-item picker-row" role="menuitemradio" aria-checked={picked === ''} onClick={() => pick('')}>
          <span className="picker-thumb thumb-empty">
            <Spark />
          </span>
          <span className="picker-main">
            <span className="picker-name">自动</span>
          </span>
          <span className="menu-check" aria-hidden="true">
            {picked === '' && '✓'}
          </span>
        </button>
      )}
      {groups.map(([name, list]) => (
        <div key={name} className="menu-group">
          {headed && name && <div className="menu-head">{name}</div>}
          {list.map((r) => (
            <ModelRow
              key={r.model.id}
              info={info}
              row={r}
              blocker={blockers.get(r.model.id) ?? null}
              picked={r.model.id === picked}
              thumb={thumb(r.model.id)}
              pick={pick}
              onKeys={onKeys}
              onMachine={onMachine}
            />
          ))}
        </div>
      ))}
      {words && !hits.length && <p className="picker-empty">没有找到「{query.trim()}」</p>}
      {!words && !auto && shown.length === 0 ? (
        <p className="picker-empty">
          还没有能生成的模型
          <button className="link" onClick={() => onKeys('')}>
            去引擎与平台
          </button>
        </p>
      ) : (
        hidden > 0 &&
        !words && (
          <button className="link picker-more" onClick={() => setAll(true)}>
            显示不可用的 {hidden} 个
          </button>
        )
      )}
    </div>
  )
}

/** The icon of each state of the app's set a model that cannot run shows. */
const BLOCKED_ICON: Record<Exclude<RowBlocker['state'], 'lacking'>, ReactNode> = {
  unsupported: <Off />,
  uninstalled: <Download />,
  stopped: <Engine />,
  key: <Key />,
  invalidKey: <Key />,
  pending: <Clock />,
  denied: <Lock />,
  disconnected: <Link />,
}

/**
 * One model of the picker: its picture, name and what it can do, then where it runs, or the state that keeps it from
 * running, whose tip says why, with the one way to fix it beside the row.
 */
function ModelRow({
  info,
  row,
  blocker,
  picked,
  thumb,
  pick,
  onKeys,
  onMachine,
}: {
  info: BackendInfo
  row: Row
  blocker: RowBlocker | null
  picked: boolean
  thumb: string | undefined
  pick(model: string): void
  onKeys(plugin: string): void
  onMachine(machine: string): void
}) {
  const { model, places, drops, inputIssue } = row
  const tip = !blocker ? model.note : blocker.state === 'lacking' ? blocker.why : blockedTip(blocker.state, blocker.why)
  // A platform the last check did not reach may answer now, so its model stays a choice that says it may not.
  const away = blocker ? undefined : modelUnreached(info, model.id)
  // A place whose key is missing or refused runs nothing, so it is no place to count.
  const free = keyed(info, places)
  const where = free.length > 1 ? `${free.length} 个位置` : placeKind(info, free[0] ?? model.backend)
  // Greyed with aria-disabled, as a disabled row would keep its tip from the pointer and the keyboard.
  const greyed = !!blocker && !picked
  const button = (
    <button
      className="menu-item picker-row"
      role="menuitemradio"
      aria-checked={picked}
      aria-label={model.name}
      aria-disabled={greyed ? 'true' : undefined}
      aria-description={tip}
      data-tip={tip}
      onClick={greyed ? undefined : () => pick(model.id)}
    >
      {thumb ? (
        <img className="picker-thumb" src={thumbUrl(thumb)} alt="" />
      ) : (
        <span className="picker-thumb thumb-empty">
          <Models />
        </span>
      )}
      <span className="picker-main">
        <span className="picker-name">{model.name}</span>
        <span className="picker-chips">
          {capabilityTags(model.capabilities).map((tag) => (
            <Chip key={tag} tone={tag.includes('视频') || tag === '首尾帧' ? 'video' : 'neutral'}>
              {tag}
            </Chip>
          ))}
          {drops && <Chip tone="warn">LoRA 不适用</Chip>}
          {inputIssue && (
            <Chip tone="warn" tip={inputIssue}>
              输入需调整
            </Chip>
          )}
        </span>
      </span>
      {blocker?.state === 'lacking' ? (
        // As the card counts what its model lacks, one need for each thing listed.
        <Chip tone="warn" tip={tip}>
          缺 {model.lacking?.length} 项
        </Chip>
      ) : blocker ? (
        <StateBadge state={blocker.state} why={blocker.why} icon={BLOCKED_ICON[blocker.state]} />
      ) : away ? (
        <Chip tone="warn" tip={blockedTip('disconnected', away)}>
          {BLOCKED.disconnected}
        </Chip>
      ) : (
        <Chip tone="info">{where}</Chip>
      )}
      <span className="menu-check" aria-hidden="true">
        {picked && '✓'}
      </span>
    </button>
  )
  const plugin = blocker?.plugin
  if (!blocker) return button
  const machine = blocker.machine
  if (machine !== undefined)
    return (
      <div className="picker-fix">
        {button}
        <button className="link" onClick={() => onMachine(machine)}>
          去引擎与平台
        </button>
      </div>
    )
  if (plugin === undefined) return button
  const platform = info.backends.find((b) => b.plugin === plugin && places.includes(b.id))
  return (
    <div className="picker-fix">
      {button}
      <button className="link" onClick={() => onKeys(plugin)}>
        {blocker.state !== 'key' && blocker.state !== 'invalidKey' ? '去引擎与平台' : platform ? keyAction(platform) : '填写密钥'}
      </button>
    </div>
  )
}

/**
 * Where `model` can run, each backend that offers it: what a run there costs and about how long it takes, and on this
 * machine or a remote one its file's size against that graphics card's memory. The quickest one is marked; one whose
 * platform has no key yet links to where it is filled in. A remote machine's shows its state and rate, and while it is
 * not connected cannot be chosen, saying why, with 连接 when connecting is what it waits for. The time is what the
 * check of picture `node` says where it runs now, else what the place declares or the project's runs there took.
 * `choose` makes one the model's own.
 */
export function PlaceChooser({
  store,
  info,
  doc,
  library,
  gpu,
  model,
  node = '',
  refs = [],
  tier,
  ask,
  places,
  choose,
  onKeys,
}: {
  store: Store
  info: BackendInfo
  doc: ProjectDocument
  library: LibraryEntry[]
  gpu: GpuState
  model: string
  /** The picture whose 运行于 this is, checked where it runs; none for a model chosen elsewhere, as an edit step's. */
  node?: string
  /** The recipe's own record of its models, which names one no backend and no library entry here does. */
  refs?: Recipe['refs']
  tier: string
  /** The first time: the chooser says it asks once. */
  ask: boolean
  /** When adding from a picture, only locations that accept the requested use. */
  places?: readonly string[]
  choose(backend: string): void
  onKeys(plugin: string): void
}) {
  const envs = useStore(store, (s) => s.envs)
  const results = Object.values(doc.nodes).flatMap((node) => readImage(node)?.results ?? [])
  const at = placeOf(info, model)
  const entries = (places ?? placesOf(info, model)).flatMap((p) => info.models.find((m) => m.id === model && m.backend === p) ?? [])
  const name = modelTitle(info, library, { model, refs })
  // The kernel checks a picture only where it runs now, so another place's time is what it declares or took before.
  const check = useCheck(store, node, [])?.[0]?.result
  const checked = at !== undefined && check?.ok ? check.seconds : undefined
  // A run makes the picture's 数量 one after another, as its card's estimate counts them; an edit step's model makes one.
  const count = readImage(doc.nodes[node])?.recipe?.count ?? 1
  const seconds = new Map(
    entries.map((m) => {
      const one = (m.backend === at ? checked : undefined) ?? runSeconds(m, results)
      return [m.backend, one === undefined ? undefined : one * count]
    }),
  )
  const timed = entries.filter((m) => seconds.get(m.backend) !== undefined && !placeBlocker(info, envs, model, m.backend))
  const fastest =
    timed.length > 1 ? timed.reduce((a, b) => ((seconds.get(b.backend) ?? 0) < (seconds.get(a.backend) ?? 0) ? b : a)) : undefined
  const machineOf = (backend: string) => info.backends.find((b) => b.id === backend)?.machine
  const remote = entries.some((m) => machineOf(m.backend) !== undefined)
  const { machines } = useMachines(store, remote)
  return (
    <div className="places">
      <div className="menu-head">选择「{name}」的运行位置</div>
      {ask && (
        <p className="places-note">
          {places ? '记住本次选择，可在「运行于」更改。' : '第一次用这个模型时问一次，之后记住。随时可以在「运行于」中改。'}
        </p>
      )}
      {entries.map((m) => {
        const { name: where, cloud } = placeName(info, m.backend)
        const id = machineOf(m.backend)
        const machine = id === undefined ? undefined : machines?.machines.find((x) => x.id === id)
        const away = machine && machine.state.state !== 'connected' ? awayReason(machine) : undefined
        const blocker = placeBlocker(info, envs, model, m.backend)
        const platform = info.backends.find((b) => b.id === m.backend)
        const why = away ?? (blocker && blocker.fix !== 'key' ? blocker.reason : unreachedTip(info, m.backend))
        const tip = away ?? blocker?.reason ?? unreachedTip(info, m.backend)
        const price = m.prices?.find((p) => p.tier === tier) ?? m.prices?.[0]
        // A machine's rate is its chip; one not heard of yet may have one.
        let cost: string | undefined
        if (price) cost = price.amount ? priceText(price) : '免费'
        else if (!machine?.rate && (cloud || platform?.billed)) cost = '价格未知'
        else if (id === undefined || (machine && !machine.rate)) cost = '免费'
        const s = seconds.get(m.backend)
        const size = entryOf(m, library)?.size
        const vram = id === undefined ? gpu.devices[0]?.totalBytes : machine?.gpus?.[0]?.totalBytes
        const connect = machine && (machine.state.state === 'disconnected' || machine.state.state === 'failed')
        return (
          <div key={m.backend} className="place-row">
            <button
              className="menu-item place-pick"
              role="menuitemradio"
              aria-checked={m.backend === at}
              aria-label={where}
              aria-disabled={away === undefined ? undefined : 'true'}
              aria-description={tip}
              data-tip={tip}
              onClick={away === undefined ? () => choose(m.backend) : undefined}
            >
              <span className="place-name">
                {machine?.engines.find((e) => e.id === m.backend)?.name ?? where}
                {machine ? <MachineChip m={machine} /> : <Chip tone={cloud ? 'info' : 'neutral'}>{placeKind(info, m.backend)}</Chip>}
                {machine && <RateChip m={machine} />}
                {m === fastest && <Chip tone="accent">最快</Chip>}
                <span className="menu-check" aria-hidden="true">
                  {m.backend === at && '✓'}
                </span>
              </span>
              <span className="place-stats">
                {cost && <Stat label="花费">{cost}</Stat>}
                {s !== undefined && (
                  <Stat label="预计用时" mono>
                    {`约 ${Math.max(1, Math.round(s))} 秒`}
                  </Stat>
                )}
                {!cloud && size !== undefined && vram !== undefined && (
                  <Meter
                    label="显存"
                    segments={[{ value: size, tone: size > vram ? 'danger' : 'ok' }]}
                    max={vram}
                    valueText={`${gb(size)} / ${gb(vram)}`}
                  />
                )}
              </span>
              {why && <span className="picker-why">{why}</span>}
            </button>
            {connect && (
              <IconButton
                label={machine.state.state === 'failed' ? '重试连接' : '连接'}
                onClick={() => void api.machinesConnect(machine.id).catch(act.failed)}
              >
                {machine.state.state === 'failed' ? <Again /> : <Link />}
              </IconButton>
            )}
            {blocker?.fix === 'key' && blocker.plugin && platform && (
              <button className="link" onClick={() => onKeys(blocker.plugin ?? '')}>
                {keyAction(platform)}
              </button>
            )}
          </div>
        )
      })}
    </div>
  )
}

/**
 * The 模型 chip's menu: the picker of `listed`, and once a model several backends offer is picked for the first time,
 * the chooser for where it runs, in its place. `pick` makes a model the one used; `tier` is the one prices are told for.
 * `onKeys` opens a plugin's platform or engine in 引擎与平台, where what keeps one of its models from running is fixed.
 */
export function ModelMenu({
  store,
  doc,
  info,
  library,
  gpu,
  listed,
  picked,
  auto = false,
  tier,
  pick,
  close,
  onKeys,
}: {
  store: Store
  doc: ProjectDocument
  info: BackendInfo
  library: LibraryEntry[]
  gpu: GpuState
  listed: Row[]
  picked: string
  /** 自动 is one of the choices (ModelPicker). */
  auto?: boolean
  tier: string
  pick(model: string): void
  close(): void
  onKeys(plugin: string): void
}) {
  const [asking, setAsking] = useState<string | null>(null)
  const envs = useStore(store, (s) => s.envs)
  if (asking) {
    return (
      <PlaceChooser
        store={store}
        info={info}
        doc={doc}
        library={library}
        gpu={gpu}
        model={asking}
        tier={tier}
        ask
        choose={(backend) => void api.runOn(asking, backend).then(close, act.failed)}
        onKeys={onKeys}
      />
    )
  }
  return (
    <ModelPicker
      doc={doc}
      info={info}
      envs={envs}
      listed={listed}
      picked={picked}
      auto={auto}
      pick={(model) => {
        pick(model)
        if (model && asksWhere(info, model)) setAsking(model)
        else close()
      }}
      onKeys={onKeys}
      onMachine={(machine) => {
        close()
        jump(store, machineCard(machine))
      }}
    />
  )
}
