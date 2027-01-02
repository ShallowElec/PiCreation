/**
 * The 模型库's 模型 tab: every model the kernel's library query finds, searched and counted there (modelQuery.ts),
 * as cards or a dense list, with the facets to narrow it, the unrecognised files folded away, a bar for what is
 * selected, and the folders the library reads. A card dragged onto the canvas drafts a picture with its model. With
 * remote machines on, a model a machine holds says where its copies are, and the bar gets selected models onto one.
 */
import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import { createPortal } from 'react-dom'
import type { BackendInfo, BackendModel, BackendSummary, EnvInfo, ProjectModels } from '@picreation/kernel/shared/api'
import { RESERVE, SERVER_MACHINE, type MachineInfo } from '@picreation/kernel/shared/calls/machines'
import { itemOffered } from '@picreation/kernel/shared/calls/worker'
import { gb } from '@picreation/kernel/shared/gpu'
import { canMake, capabilitiesOf, money, runnableModels } from '@picreation/kernel/shared/image'
import {
  compareEngines,
  moreOptions,
  remainingDownload,
  revisionOptions,
  type EngineOption,
  type EnginePerformance,
} from '@picreation/kernel/shared/performance'
import type { Worded } from '@picreation/kernel/shared/reason'
import {
  againFrom,
  MODEL_FORMATS,
  type Facet,
  type LibraryModel,
  type ModelSearch,
  type ModelFolder,
  type ModelState,
  type ModelsPage,
  sourceOf,
} from '@picreation/kernel/shared/models'
import {
  engineBuilds,
  engineState,
  envsOf,
  keyAction,
  localStart,
  modelStanding,
  placeBlocker,
  recommends,
  runsOn,
  unreached,
  type ModelStanding,
  type Standing,
} from '@picreation/kernel/shared/standing'
import type { LibraryItem, ModelCard, ModelKind, Price } from '@picreation/plugin-api'
import * as act from '../../actions'
import { within } from '../../actions/library'
import { api } from '../../bridge'
import { Choice, Chip as MenuChip, IconMenu, MenuAction, MenuItem } from '../../canvas/controls'
import { incompatible, workOf, type PicturePlan } from '../../canvas/engineTime'
import { EDITOR_TYPE, MODEL_TYPE, type DraggedModel } from '../../canvas/incoming'
import { Again, Check, Close, Download, FolderOpen, Heart, IconButton, Import, More, Plus, Trash, Updates } from '../../icons'
import { isEnter, isTyping } from '../../keys'
import { capabilityName, familyNames, OWN_MACHINE, tierName } from '../../labels'
import { holdModal, ownsKeys } from '../../modal'
import { useShortWide } from '../../narrow'
import { CANVAS, jump, placeAt, type Where } from '../../places/places'
import { PlaceToolsContext } from '../../places/stepIn'
import { Reveal } from '../Reveal'
import { Said } from '../../said'
import { holds, useStore, type Store } from '../../store'
import { SearchField, Switch } from '../../ui/inputs'
import { blockedTip, BLOCKED, Chip, CountBadge, Empty, Stat, Status, StatusDot, Unavailable, type Tone } from '../../ui/labels'
import { Meter } from '../../ui/meters'
import { LibraryRow, ModelLicence } from './libraryRow'
import { ASKED, useAsked } from './SiteFinder'
import { engineInstall } from './Engine'
import { machineCard } from './MachineBilling'
import { MachineChip, RateChip, useMachines } from './Machines'
import { ModelFacts } from './ModelFacts'
import { ModelSiteInfo } from './ModelSiteInfo'
import { sampleTime, Source, TaskFacts, Variant } from './Performance'
import { bytes, Foot, Group, Row } from './primitives'

export const KINDS: Record<ModelKind, string> = {
  model: '大模型',
  video: '视频模型',
  lora: 'LoRA',
  control: 'ControlNet',
  'text-encoder': '文本编码器',
  vae: 'VAE',
  embedding: 'Embedding',
  upscaler: '放大模型',
  other: '其他',
}

/** A loaded transparent pixel used to keep Chromium's native drag preview out of the canvas landing preview. */
const TRANSPARENT_PIXEL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgAAAABQABpfZFQAAAAABJRU5ErkJggg=='

/** The models the backends recommend, at the top of 获取模型, which the place scrolls to when it opens there. */
export const OFFERED: Where = { ...placeAt('sites'), setting: 'offered' }

/**
 * Whether the page may change the library: its machine's owner may. A member of a server sees the server's models,
 * which its owner manages, with what changes them greyed in place (`OwnerOnly`).
 */
const Manages = createContext(true)

/** On the page of a member of a server, whether their download waits for its owner, who may let anyone download at once. */
const Asks = createContext(false)

/** A file's details and the engines' own lists share one open comparison and one set of actions. */
const Comparing = createContext<[string | undefined, (key: string | undefined) => void] | null>(null)

/** Why a member of a server cannot change the library. */
const OWNERS_LIBRARY = '模型库由服务器所有者管理'

/** A control that changes the library, as a page that may not change it shows it: greyed in place, 仅所有者. */
const OwnerOnly = ({ look, label, children }: { look: string; label?: string; children: ReactNode }) => (
  <Unavailable look={look} reason="owner" {...(label === undefined ? {} : { label })} why={OWNERS_LIBRARY}>
    {children}
  </Unavailable>
)

const VIDEO_CAPABILITIES = new Set(['text-to-video', 'image-to-video', 'last-frame'])

const SOURCES: Record<string, string> = { downloaded: '应用下载', imported: '已导入', shared: '共用文件夹', cloud: '云端' }

const STATES: Record<ModelState, { tone: Tone; label: string; tip?: string }> = {
  ready: { tone: 'ok', label: '可用' },
  partial: { tone: 'warn', label: '缺配件' },
  incomplete: { tone: 'warn', label: '不完整', tip: '文件不完整：重新下载或复制后可用' },
  downloading: { tone: 'info', label: '下载中' },
  identifying: { tone: 'info', label: '识别中' },
  update: { tone: 'accent', label: '可更新' },
  unrecognised: { tone: 'neutral', label: '未识别' },
}

/** The states that keep a model from running here, each a word of the app's set; a platform not reached is a warning. */
const BLOCKED_TONES: Record<Extract<Standing, keyof typeof BLOCKED>, Tone> = {
  uninstalled: 'neutral',
  stopped: 'neutral',
  key: 'neutral',
  invalidKey: 'neutral',
  disconnected: 'warn',
  unsupported: 'neutral',
}
type Blocked = keyof typeof BLOCKED_TONES
const isBlocked = (state: Standing): state is Blocked => state in BLOCKED_TONES

/** A state's dot and word, in the 状态 filter as on the cards. */
const stateLook = (state: Standing): { tone: Tone; label: string } =>
  isBlocked(state) ? { tone: BLOCKED_TONES[state], label: BLOCKED[state] } : STATES[state]

/**
 * How a model stands (`modelStanding`), as its card, its row and its details show it: a platform's model that can run
 * says 云端, a blocked one says why in its tip, and one its engine lacks things for counts them, as the model picker does.
 */
function look(m: LibraryModel, { state, why }: ModelStanding): { tone: Tone; label: string; tip?: string } {
  if (isBlocked(state)) return { ...stateLook(state), tip: blockedTip(state, why) }
  if (state === 'partial' && m.lacking) return { ...STATES.partial, label: `缺 ${m.lacking.count} 项`, tip: m.lacking.why }
  return m.source === 'cloud' ? { tone: 'ok', label: '云端' } : STATES[state]
}

/** A model's state as a pill, with why in its tip where the state has one. */
function Standing({ model, standing }: { model: LibraryModel; standing: ModelStanding }) {
  const { tone, label, tip } = look(model, standing)
  return (
    <Status tone={tone} tip={tip}>
      {label}
    </Status>
  )
}

/** The orders the kernel sorts the library in; size, last used and added put the most first. */
const SORTS: Record<ModelSearch['sort'], string> = { name: '名称', size: '大小', used: '最近使用', added: '添加时间' }

/** The settings a model's card may say it works best with, by the names the parameters have in the app. */
const SETTING_NAMES: Record<string, string> = {
  steps: '步数',
  cfg: 'CFG',
  sampler: '采样器',
  scheduler: '调度器',
  seed: '种子',
  width: '宽',
  height: '高',
  shift: '偏移',
  denoise: '重绘幅度',
  strength: '权重',
}

/** The states the grid shows; the unrecognised files fold into a group of their own under it. */
const SHOWN_STATES: Standing[] = [
  'ready',
  'partial',
  'incomplete',
  'downloading',
  'identifying',
  'update',
  'uninstalled',
  'stopped',
  'key',
  'invalidKey',
  'disconnected',
  'unsupported',
]

const PARTS = { vae: 'VAE', 'text-encoder': '文本编码器' }

const PER: Record<Price['per'], string> = { run: '张', second: '秒', megapixel: '百万像素', hour: '小时' }

/** A licence that forbids commercial use, by the words the common ones are named with (FLUX.1 dev's, CC BY-NC). */
const NON_COMMERCIAL = /non[-_ ]?commercial|(^|[^a-z])nc([^a-z]|$)|非商用/i

/** The facets the column offers, in order, each with the name over its chips and the words of a value. */
const FACET_GROUPS: { facet: Facet; title: string; label(value: string, names: Names): string }[] = [
  { facet: 'kind', title: '种类', label: (v) => KINDS[v as ModelKind] ?? v },
  { facet: 'base', title: '基础模型', label: (v, { families }) => families.get(v) ?? v },
  { facet: 'makes', title: '能力', label: (v) => capabilityName(v) ?? v },
  { facet: 'runsOn', title: '运行于', label: (v, { backends }) => backends.get(v) ?? v },
  { facet: 'source', title: '来源', label: (v) => SOURCES[v] ?? v },
  { facet: 'licence', title: '许可', label: (v) => v },
  { facet: 'favourite', title: '收藏', label: () => '已收藏' },
]

/**
 * The names of the backends and of the model families, by id, and the remote machines; and what a model's state is told
 * from (`modelStanding`): the backends, and the Python environments of this machine's plugins.
 */
interface Names {
  backends: ReadonlyMap<string, string>
  families: ReadonlyMap<string, string>
  machines: ReadonlyMap<string, MachineInfo>
  info: Pick<BackendInfo, 'backends'>
  envs: readonly EnvInfo[]
  /** The page is a server's, where this kernel's own machine is the server. */
  server?: boolean
  /**
   * The person's own projects with the ids their recipes name models by, as the 模型库 lists them; absent until the
   * kernel has said.
   */
  uses?: readonly ProjectModels[]
}
type Facets = ModelSearch['facets']

/** The names of the person's own projects whose recipes name any of `models`. */
function projectsUsing(models: readonly LibraryModel[], uses: readonly ProjectModels[] = []): string[] {
  const ids = new Set(models.map((m) => m.id))
  return uses.filter((p) => p.refs.some((r) => ids.has(r))).map((p) => p.name)
}

/** How many projects a confirm names before it counts the rest. */
const NAMED_PROJECTS = 3

/** 「海报」「封面」, or 「海报」「封面」「草稿」等 5 个项目 past three. */
const projectList = (names: readonly string[]) =>
  names
    .slice(0, NAMED_PROJECTS)
    .map((n) => `「${n}」`)
    .join('') + (names.length > NAMED_PROJECTS ? `等 ${names.length} 个项目` : '')

/** The cards' and the list's rows: each one's height with the gap under it, and a card's narrowest width. */
const GRID = { row: 276, min: 232, gap: 16 }
const LIST = { row: 52, min: 0, gap: 0 }
type Layout = typeof GRID
/** Rows drawn above and below the window, so a quick scroll does not show them empty. */
const OVERSCAN = 2
/** Models asked of the kernel at a time: two of these cover any window, at an offset that moves by one. */
const CHUNK = 100

/** `facets` with `value` of `facet` asked or no longer asked. */
function toggled(facets: Facets, facet: Facet, value: string): Facets {
  const now = facets[facet] ?? []
  const next = now.includes(value) ? now.filter((v) => v !== value) : [...now, value]
  const rest = { ...facets }
  delete rest[facet]
  return next.length ? { ...rest, [facet]: next } : rest
}

/** A picture's worth of colour for a model with no cover of its own, the same each time for the same weights. */
function cover(seed: string): string {
  let n = 0
  for (const c of seed) n = (n * 31 + c.charCodeAt(0)) >>> 0
  const hue = n % 360
  return `linear-gradient(135deg, oklch(0.6 0.09 ${hue}), oklch(0.24 0.04 ${(hue + 70) % 360}))`
}

const pricePer = (p: Price) => `${money(p)}/${PER[p.per]}`

/** What a card's corner says: a platform's model its first platform's first price, or nothing where it has none; a file its size. */
const sizeOrPrice = (m: LibraryModel) => {
  const p = m.platforms?.[0]?.prices?.[0]
  return p ? pricePer(p) : m.source === 'cloud' ? undefined : bytes(m.size)
}

/** The states of a file that is no model yet, or no more. */
const NOT_READY = new Set<ModelState>(['downloading', 'incomplete', 'unrecognised'])

/**
 * What dragging `m` onto the canvas drafts with: none for a part such as a text encoder, a file not ready, or a model
 * that makes no picture or video by itself, as one that only edits, which would draft with another model.
 */
export function draggedOf(m: LibraryModel, info: BackendInfo): DraggedModel | null {
  const kind = m.kind === 'video' ? 'model' : m.kind
  if ((kind !== 'model' && kind !== 'lora' && kind !== 'vae') || NOT_READY.has(m.state)) return null
  const runs = info.models.find((c) => c.id === m.id)
  if (runs && kind === 'model' && !canMake(info, m.id, 'image') && !canMake(info, m.id, 'video')) return null
  const sha256 = m.entry?.sha256
  return {
    ref: { kind, name: m.name, ...(sha256 ? { sha256 } : {}), ...(m.architecture ? { family: m.architecture } : {}) },
    ...(kind === 'model' && runs ? { model: runs.id } : {}),
  }
}

const EDITS = ['instruct-edit', 'camera-angle', 'inpaint', 'outpaint', 'upscale', 'remove-background']

/** Whether `m` edits pictures and makes none by itself, which the canvas says when it is dragged there. */
const onlyEdits = (m: LibraryModel, info: BackendInfo): boolean =>
  !NOT_READY.has(m.state) && !draggedOf(m, info) && capabilitiesOf(info, m.id).some((c) => EDITS.includes(c))

/**
 * The model's chips: what kind it is, a licence that keeps it from commercial use, its family and what it can make. The
 * licence comes before the chips a card may have too many of to show.
 */
function Chips({ model: m, names: { families, uses } }: { model: LibraryModel; names: Pick<Names, 'families' | 'uses'> }) {
  const licence = m.entry?.card.licence
  const used = projectsUsing([m], uses).length
  return (
    <span className="model-chips">
      {m.kind !== 'model' && <Chip tone={m.kind === 'video' ? 'video' : 'neutral'}>{KINDS[m.kind]}</Chip>}
      {licence && NON_COMMERCIAL.test(licence) && <Chip tone="danger">非商用许可</Chip>}
      {used > 0 && <Chip tone="accent">用于 {used} 个项目</Chip>}
      {m.architecture && <Chip>{families.get(m.architecture) ?? m.architecture}</Chip>}
      {(m.creativeTags ? [...m.capabilities, ...m.creativeTags] : m.capabilities).flatMap((c) => {
        const name = capabilityName(c)
        return name
          ? [
              <Chip key={c} tone={VIDEO_CAPABILITIES.has(c) ? 'video' : 'neutral'}>
                {name}
              </Chip>,
            ]
          : []
      })}
    </span>
  )
}

/** Where its bytes are, the first place in the tip; on the desktop app the button shows it in the file manager. */
function Location({ model }: { model: LibraryModel }) {
  const [path, ...others] = model.locations
  if (path === undefined) return null
  const tip = others.length ? `${path}（另有 ${others.length} 处）` : path
  return <Reveal path={path} tip={tip} small icon={<FolderOpen />} />
}

/**
 * The one way on for a platform's model that none of its platforms can run: to the platform's key, to give or change
 * it, or asking the platforms the last check did not reach again.
 */
function PlatformFix({
  model,
  standing: { state, at },
  info,
  onEngines,
}: {
  model: LibraryModel
  standing: ModelStanding
  info: Names['info']
  onEngines: Pickable['onEngines']
}) {
  if (state === 'disconnected') {
    const retry = () => void Promise.all(model.runsOn.filter((id) => unreached(info, id)).map((id) => api.checkKey(id))).catch(act.failed)
    return (
      <button type="button" className="link" onClick={retry}>
        重试
      </button>
    )
  }
  if ((state !== 'key' && state !== 'invalidKey') || !at) return null
  return (
    <button type="button" className="link" onClick={() => onEngines(at.plugin)}>
      {keyAction(at)}
    </button>
  )
}

/** The way on for a file that is not whole any more: downloading it again from where the app got it. */
function DownloadAgain({ model }: { model: LibraryModel }) {
  if (!useContext(Manages)) return <OwnerOnly look="link">重新下载</OwnerOnly>
  return (
    <button type="button" className="link" onClick={() => void act.models.downloadAgain(model.id)}>
      重新下载
    </button>
  )
}

/**
 * The platforms or the installed engines that run it; where nothing installed can, the way to install an engine, its
 * whole name in the tip where the row cuts it short; and for a platform's model none can run, or a file that is not
 * whole, the way on.
 */
function RunsOn({
  model,
  standing,
  names,
  onEngines,
}: {
  model: LibraryModel
  standing: ModelStanding
  names: Pick<Names, 'backends' | 'info'>
  onEngines: Pickable['onEngines']
}) {
  const { state, at, runs } = standing
  if (state === 'uninstalled') {
    const label = at ? `安装 ${at.name}` : '安装引擎'
    return (
      <button type="button" className="link" data-tip={label} aria-description={label} onClick={() => onEngines(at?.plugin)}>
        {label}
      </button>
    )
  }
  if (state === 'incomplete' && model.entry && againFrom(model.entry)) return <DownloadAgain model={model} />
  if (state === 'disconnected' && at?.machineOffline && at.machine !== undefined && at.machine !== SERVER_MACHINE)
    return (
      <button type="button" className="link" onClick={() => onEngines(at.plugin, at.machine)}>
        去远程机器
      </button>
    )
  if (model.source !== 'cloud')
    return runs.map((b) => (
      <Chip key={b.id} tone={b.ready ? 'ok' : 'neutral'}>
        {b.name}
      </Chip>
    ))
  if (isBlocked(state)) return <PlatformFix model={model} standing={standing} info={names.info} onEngines={onEngines} />
  return model.runsOn.map((b) => (
    <Chip key={b} tone="ok">
      {names.backends.get(b) ?? b}
    </Chip>
  ))
}

/**
 * Where its copies are once a remote machine holds one: 本机 and each machine, with how its connection stands. On a
 * server's page, the kernel's own copy and its worker's are both on the server, one place named 服务器, which the chip of
 * the engine it runs on names already: it shows only beside a copy elsewhere.
 */
function Places({ model, machines, server }: { model: LibraryModel; machines: Names['machines']; server: boolean }) {
  const held = model.machines.filter((p) => p.present)
  if (!held.some((p) => p.machine !== null)) return null
  const named = (machine: string | null) =>
    machine === SERVER_MACHINE || (machine === null && server)
      ? OWN_MACHINE.server.name
      : machine === null
        ? OWN_MACHINE.here.name
        : '远程机器'
  const shown = [...new Map(held.map(({ machine }) => [machines.get(machine ?? '')?.id ?? named(machine), machine])).entries()]
  if (server && shown.length === 1) return null
  return (
    <>
      {shown.map(([key, machine]) => {
        const m = machine === null ? undefined : machines.get(machine)
        return m ? <MachineChip key={key} m={m} /> : <Chip key={key}>{key}</Chip>
      })}
    </>
  )
}

/** A part the model lacks that a backend's library offers to download. */
const fetchable = (model: LibraryModel) => model.missing?.[0]?.offers[0] !== undefined

/**
 * Whether the model's one action is the part it lacks: not while no engine here runs it, as the engine comes first and
 * the part does nothing without one, nor where the model does not run here at all.
 */
const filling = (model: LibraryModel, { state }: ModelStanding) =>
  model.missing?.[0] !== undefined && state !== 'uninstalled' && state !== 'unsupported'

/** For a model that lacks a part: the one download that fetches it, or, where none is known, what it lacks. */
function Fill({ model }: { model: LibraryModel }) {
  const manages = useContext(Manages)
  const asks = useContext(Asks)
  const part = model.missing?.[0]
  if (!part) return null
  const offer = part.offers[0]
  if (!offer) return <Chip tone="warn">缺 {PARTS[part.kind]}</Chip>
  // A member's download of what the server's engine offers is theirs to ask for, as a model found in 获取模型 is.
  const fill = () => void (manages ? act.library.download(offer.item, offer.backend) : act.library.request(offer.item, offer.backend, asks))
  return (
    <button type="button" className="model-fill" {...(!manages && asks && { 'data-tip': ASKED, 'aria-description': ASKED })} onClick={fill}>
      <span>补全 {PARTS[part.kind]}</span>
      {offer.size !== undefined && <span className="ui-mono">{bytes(offer.size)}</span>}
    </button>
  )
}

/** A download under way into the library, as far as it has come. */
function Progress({ model }: { model: LibraryModel }) {
  const { progress } = model
  if (!progress) return null
  const share = progress.size ? progress.bytes / progress.size : 0
  return <Meter value={share} progress label="下载进度" valueText={progress.size ? `${Math.round(share * 100)}%` : bytes(progress.bytes)} />
}

interface Pickable {
  model: LibraryModel
  names: Names
  selected: boolean
  onSelect(): void
  /** Starts dragging the model onto the canvas; absent for one that neither drafts there nor is refused by a reason. */
  onDragStart?: (e: DragEvent) => void
  /** Opens 引擎与平台, at the card of the plugin given, for a model nothing installed here runs. */
  onEngines(plugin?: string, machine?: string): void
}

/** The ring that selects a card or a row, so the keyboard reaches what a click on the card does. */
const PickRing = ({ model, selected, onSelect }: Pick<Pickable, 'model' | 'selected' | 'onSelect'>) => (
  <button
    type="button"
    className="model-pick"
    role="checkbox"
    aria-checked={selected}
    aria-label={`选择 ${model.name}`}
    onClick={(e) => {
      e.stopPropagation()
      onSelect()
    }}
  />
)

/** A click on a card or a row selects it, unless it was on one of its buttons. */
const selecting = (onSelect: () => void) => (e: { target: EventTarget }) => {
  if (!(e.target instanceof Element && e.target.closest('button'))) onSelect()
}

/** One model as a card: its cover, how it stands, its name and size or price, its chips, and what runs it. */
export function ModelTile({ model, names, selected, onSelect, onDragStart, onEngines }: Pickable) {
  const picture = model.entry?.card.cover
  const standing = modelStanding(model, names.info, names.envs)
  const fill = filling(model, standing)
  return (
    <div
      className={`model-cell${selected ? ' selected' : ''}`}
      draggable={!!onDragStart}
      onDragStart={onDragStart}
      onClick={selecting(onSelect)}
    >
      <div className="ui-card model-card">
        <div className="model-cover" style={{ background: cover(model.entry?.sha256 ?? model.id) }}>
          {/* The colours stay under it: a picture that does not load, with no words to show, leaves them in sight. */}
          {picture && <img className="model-cover-picture" src={picture} alt="" loading="lazy" draggable={false} />}
          <Standing model={model} standing={standing} />
          <PickRing model={model} selected={selected} onSelect={onSelect} />
        </div>
        <div className="model-body">
          <div className="model-title">
            <span className="model-name" data-tip={model.name} aria-description={model.name}>
              {model.name}
            </span>
            {model.favourite && (
              <span className="model-favourite" role="img" aria-label="已收藏" data-tip="已收藏">
                <Heart filled />
              </span>
            )}
            <span className="ui-mono model-size">{sizeOrPrice(model)}</span>
          </div>
          <Progress model={model} />
          <Chips model={model} names={names} />
          <span className="model-runs">
            {fill && <Fill model={model} />}
            {!(fill && fetchable(model)) && (
              <>
                <RunsOn model={model} standing={standing} names={names} onEngines={onEngines} />
                <Places model={model} machines={names.machines} server={!!names.server} />
                <Location model={model} />
              </>
            )}
          </span>
        </div>
      </div>
    </div>
  )
}

/** One model as a row of the dense list: its state a dot, or the word where it cannot run, which a dot would not say. */
export function ModelLine({ model, names, selected, onSelect, onDragStart, onEngines }: Pickable) {
  const standing = modelStanding(model, names.info, names.envs)
  const { tone, label } = look(model, standing)
  return (
    <div
      className={`model-line${selected ? ' selected' : ''}`}
      draggable={!!onDragStart}
      onDragStart={onDragStart}
      onClick={selecting(onSelect)}
    >
      <PickRing model={model} selected={selected} onSelect={onSelect} />
      {isBlocked(standing.state) ? <Standing model={model} standing={standing} /> : <StatusDot tone={tone} label={label} />}
      <span className="model-name" data-tip={model.name} aria-description={model.name}>
        {model.name}
        {model.favourite && (
          <span className="model-favourite" role="img" aria-label="已收藏" data-tip="已收藏">
            <Heart filled />
          </span>
        )}
      </span>
      <Chips model={model} names={names} />
      <span className="model-runs">
        {filling(model, standing) ? (
          <Fill model={model} />
        ) : (
          <RunsOn model={model} standing={standing} names={names} onEngines={onEngines} />
        )}
        <Places model={model} machines={names.machines} server={!!names.server} />
      </span>
      <span className="ui-mono model-size">{sizeOrPrice(model)}</span>
      <Location model={model} />
    </div>
  )
}

/**
 * The column of facets: chips with how many each would find, and the states with their dots. 未识别 is no filter, as
 * those files are listed in a fold of their own under the results: `onUnrecognised` opens it and brings it into view.
 */
export function FacetColumn({
  page,
  facets,
  names,
  onChange,
  onUnrecognised,
}: {
  page: ModelsPage
  facets: Facets
  names: Names
  onChange(facets: Facets): void
  onUnrecognised(): void
}) {
  const asked = (facet: Facet, value: string) => facets[facet]?.includes(value) ?? false
  const values = (facet: Facet) =>
    Object.entries(page.facets[facet])
      .filter(([value, count]) => count > 0 || asked(facet, value))
      .sort(([, a], [, b]) => b - a)
  const states = values('state').filter(([s]) => s !== 'unrecognised')
  const others = page.facets.state.unrecognised ?? 0
  return (
    <aside className="model-facets" aria-label="筛选">
      {FACET_GROUPS.map(({ facet, title, label }) => {
        const shown = values(facet)
        return (
          shown.length > 0 && (
            <div key={facet} className="model-facet" role="group" aria-label={title}>
              <h3>{title}</h3>
              <span className="model-chips">
                {shown.map(([value, count]) => (
                  <Chip key={value} selected={asked(facet, value)} onClick={() => onChange(toggled(facets, facet, value))}>
                    {label(value, names)}
                    <span className="model-facet-count">{count}</span>
                  </Chip>
                ))}
              </span>
            </div>
          )
        )
      })}
      {(states.length > 0 || others > 0) && (
        <div className="model-facet model-states" role="group" aria-label="状态">
          <h3>状态</h3>
          {states.map(([value, count]) => (
            <button
              key={value}
              type="button"
              aria-pressed={asked('state', value)}
              onClick={() => onChange(toggled(facets, 'state', value))}
            >
              <StatusDot tone={stateLook(value as Standing).tone} />
              {stateLook(value as Standing).label}
              <span className="model-facet-count">{count}</span>
            </button>
          ))}
          {others > 0 && (
            <button type="button" onClick={onUnrecognised}>
              <StatusDot tone="neutral" />
              未识别
              <span className="model-facet-count">{others}</span>
            </button>
          )}
        </div>
      )}
    </aside>
  )
}

/** Which rows of a list of `cells` are in or near the window as its place scrolls, and how many cells go to a row. */
function useWindowRows(ref: RefObject<HTMLDivElement | null>, layout: Layout, cells: number) {
  const [rows, setRows] = useState({ columns: 1, first: 0, last: 12 })
  // Measured again as `cells` changes too: what shows above the list changes with it, and moves it without a scroll.
  useLayoutEffect(() => {
    const list = ref.current
    const scroller = list?.closest('.place')
    if (!list || !scroller) return
    const measure = () => {
      const columns = layout.min ? Math.max(1, Math.floor((list.clientWidth + layout.gap) / (layout.min + layout.gap))) : 1
      const top = scroller.getBoundingClientRect().top - list.getBoundingClientRect().top
      const first = Math.max(0, Math.floor(top / layout.row) - OVERSCAN)
      const last = Math.max(first, Math.ceil((top + scroller.clientHeight) / layout.row) + OVERSCAN)
      setRows((r) => (r.columns === columns && r.first === first && r.last === last ? r : { columns, first, last }))
    }
    measure()
    scroller.addEventListener('scroll', measure, { passive: true })
    const observer = new ResizeObserver(measure)
    observer.observe(list)
    observer.observe(scroller)
    return () => {
      scroller.removeEventListener('scroll', measure)
      observer.disconnect()
    }
  }, [ref, layout, cells])
  return rows
}

type Result = { page: ModelsPage; offset: number } | { error: Worded } | null

/**
 * The names of the backends and of the families, the remote machines while they are on, the backends and the envs, and
 * the person's projects with the models they use, asked again whenever the library changes.
 */
function useNames(store: Store): Names {
  const library = useStore(store, (s) => s.models)
  const [uses, setUses] = useState<readonly ProjectModels[]>()
  useEffect(() => {
    let current = true
    api.projectModels().then((answer) => current && setUses(answer), act.failed)
    return () => {
      current = false
    }
  }, [library])
  const backends = useStore(store, (s) => s.backend.backends)
  const envs = useStore(store, (s) => s.envs)
  const { entries } = useStore(store, (s) => s.contributions)
  const server = useStore(store, (s) => s.server !== undefined)
  const { machines } = useMachines(
    store,
    useStore(store, (s) => s.preferences.remoteMachines),
  )
  return useMemo(
    () => ({
      backends: new Map(backends.map((b) => [b.id, b.name])),
      families: familyNames(entries),
      machines: new Map((machines?.machines ?? []).map((m) => [m.id, m])),
      info: { backends },
      envs,
      server,
      ...(uses && { uses }),
    }),
    [backends, envs, entries, machines, server, uses],
  )
}

/** What the page may do with the library: change it (`Manages`), and on a member's page whether a download asks (`Asks`). */
function Rights({ store, children }: { store: Store; children: ReactNode }) {
  return (
    <Manages.Provider value={useStore(store, (s) => holds(s, 'admin'))}>
      <Asks.Provider value={useStore(store, (s) => s.serverState?.view?.anyone !== true)}>{children}</Asks.Provider>
    </Manages.Provider>
  )
}

/** The 模型 tab, whose controls that change the library a page that may not change it shows greyed (`Manages`). */
export function Models({ store }: { store: Store }) {
  const comparison = useState<string>()
  return (
    <Rights store={store}>
      <Comparing.Provider value={comparison}>
        <ModelsTab store={store} />
      </Comparing.Provider>
    </Rights>
  )
}

/** 可下载, at the top of 获取模型, which 浏览推荐模型 and 下载推荐模型 lead to (`OFFERED`). */
export function OfferedModels({ store }: { store: Store }) {
  return (
    <Rights store={store}>
      <div className="models-offered" data-setting={OFFERED.setting}>
        <Offered store={store} />
      </div>
    </Rights>
  )
}

function ModelsTab({ store }: { store: Store }) {
  const manages = useContext(Manages)
  const library = useStore(store, (s) => s.models)
  const backend = useStore(store, (s) => s.backend)
  const downloads = useStore(store, (s) => s.downloads)
  const names = useNames(store)
  const place = useStore(store, (s) => s.place)
  const [{ text, id }, setSearch] = useState({ text: place.search ?? '', id: place.search === undefined ? undefined : place.model })
  const opening = useRef<string | undefined>(undefined)
  const [facets, setFacets] = useState<Facets>({})
  const sort = useStore(store, (s) => s.preferences.modelsSort)
  const view = useStore(store, (s) => s.preferences.modelsView)
  // Each selected model as last seen, so the bar works on the selection itself and not on the page in view.
  const [selected, setSelected] = useState<ReadonlyMap<string, LibraryModel>>(new Map())
  const [checking, setChecking] = useState(false)
  // In a short window wide enough the bar goes on the place's heading line, where its search folds to an icon until it
  // is used and its actions go under ⋯, so two rows of cards show under it at 1280×800.
  const head = useContext(PlaceToolsContext)
  const inHead = useShortWide() ? head : null
  const [searching, setSearching] = useState(false)
  const searchField = useRef<HTMLInputElement>(null)
  const folded = inHead !== null && !searching && text === ''
  // Typing on the page searches, as a list that narrows as it is typed in does: the field unfolds and takes the focus
  // while the key is down, so the browser types the key into it. A character only, not a shortcut, and not while a
  // field has the keys or a menu or a question over the place holds them.
  useEffect(() => {
    if (!inHead) return
    const key = (e: KeyboardEvent) => {
      const typing = (e.key.length === 1 && e.key !== ' ') || e.key === 'Process'
      if (!typing || e.ctrlKey || e.metaKey || e.altKey || (e.isComposing && e.key !== 'Process') || isTyping(e.target)) return
      if (!ownsKeys('place') && !ownsKeys('selection')) return
      setSearching(true)
      searchField.current?.focus()
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [inHead])
  const [unrecognised, setUnrecognised] = useState(false)
  // Counts the times 未识别 in the column was clicked, each of which brings the fold into view once it has opened.
  const [revealed, setRevealed] = useState(0)
  const [tries, setTries] = useState(0)
  const [result, setResult] = useState<Result>(null)
  const layout = view === 'grid' ? GRID : LIST
  const listRef = useRef<HTMLDivElement>(null)
  const unrecognisedRef = useRef<HTMLElement>(null)
  const dragImage = useRef<HTMLImageElement>(null)
  const total = result && 'page' in result ? result.page.total : 0
  const filtered = text.trim() !== '' || Object.keys(facets).length > 0
  // Nothing in the library: the empty state offers every way in, so the grid does not hold its import card alone.
  const empty = result !== null && 'page' in result && total === 0 && !filtered
  const cells = empty ? 0 : total + 1
  const rows = useWindowRows(listRef, layout, cells)
  const offset = id ? 0 : Math.floor((rows.first * rows.columns) / CHUNK) * CHUNK

  // A picker knows the exact id. The title is only for the field; it can be shared by many pages of results or renamed.
  const query = useMemo<Partial<ModelSearch>>(
    () => (id ? { id } : { text, facets: { ...facets, state: facets.state?.length ? facets.state : SHOWN_STATES }, sort }),
    [id, text, facets, sort],
  )

  // Asked again whenever the library, the backends, their Python environments or the downloads change, as each changes
  // what the query finds or the states it counts.
  const { envs } = names
  useEffect(() => {
    let current = true
    act.models.query(query.id ? query : { ...query, offset, limit: 2 * CHUNK }).then(
      (page) => current && setResult({ page, offset }),
      (error: unknown) => current && setResult({ error: act.wordsOf(error) }),
    )
    return () => {
      current = false
    }
  }, [query, offset, library, backend, envs, downloads, tries])

  // Every model the search finds, not only the pages the window has asked for, as many as the kernel gives at a time.
  const selectAll = async () => {
    const all: LibraryModel[] = []
    try {
      for (let page: ModelsPage | undefined; !page || (page.models.length > 0 && all.length < page.total);) {
        page = await act.models.query({ ...query, offset: all.length, limit: 1000 })
        all.push(...page.models)
      }
    } catch (error) {
      act.failed(error)
      return
    }
    setSelected(new Map(all.map((m) => [m.id, m])))
  }

  useLayoutEffect(() => {
    if (revealed) unrecognisedRef.current?.scrollIntoView({ block: 'start' })
  }, [revealed])

  // The selected models on a page that comes in are seen as they are now, a favourite turned on among them too.
  useEffect(() => {
    if (!result || !('page' in result)) return
    // A link from the picker selects once, by id. Refreshing must not undo a subsequent 取消选择.
    if (opening.current !== undefined) {
      const model = result.page.models.find((m) => m.id === opening.current)
      opening.current = undefined
      if (model) {
        setSelected(new Map([[model.id, model]]))
        return
      }
    }
    setSelected((s) => {
      const now = result.page.models.filter((m) => s.has(m.id) && s.get(m.id) !== m)
      return now.length ? new Map([...s, ...now.map((m) => [m.id, m] as const)]) : s
    })
  }, [result])

  // Escape lets go of the selection before it leaves the place: the selection holds it over the place while there is one.
  const picked = selected.size > 0
  useEffect(() => {
    if (!picked) return
    const release = holdModal('selection')
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && ownsKeys('selection')) setSelected(new Map())
    }
    window.addEventListener('keydown', key)
    return () => {
      release()
      window.removeEventListener('keydown', key)
    }
  }, [picked])

  const toggle = (m: LibraryModel) =>
    setSelected((s) => {
      const next = new Map(s)
      if (!next.delete(m.id)) next.set(m.id, m)
      return next
    })
  // A new search or filter starts a new selection, so the bar never deletes or moves a model the person no longer sees.
  const search = (next: string) => {
    opening.current = undefined
    setSearch({ text: next, id: undefined })
    setSelected(new Map())
  }
  const filter = (next: Facets) => {
    search(text)
    setFacets(next)
  }
  // Opened at a model a message names, the library searches for it; each opening is a new place, so it searches again.
  useEffect(() => {
    if (place.search === undefined) return
    opening.current = place.model
    setSearch({ text: place.search, id: place.model })
    setSelected(new Map())
  }, [place])
  const onEngines = (plugin?: string, machine?: string) =>
    jump(store, machine === undefined ? placeAt('engine', plugin) : machineCard(machine))
  const startDrag = (m: LibraryModel) => {
    const dragged = draggedOf(m, backend)
    if (!dragged && !onlyEdits(m, backend)) return undefined
    return (e: DragEvent) => {
      if (dragged) {
        e.dataTransfer.setData(MODEL_TYPE, JSON.stringify(dragged))
        e.dataTransfer.setData('text/plain', m.name)
      } else e.dataTransfer.setData(EDITOR_TYPE, m.name)
      e.dataTransfer.effectAllowed = 'copy'
      // The canvas draws the landing preview, so its transparent pixel replaces Chromium's copy of this model card.
      if (dragImage.current) e.dataTransfer.setDragImage(dragImage.current, 0, 0)
      // The canvas is off the window while the place shows: it slides back under the pointer to take the drop.
      store.set({ place: CANVAS })
    }
  }

  const page = result && 'page' in result ? result : null
  const shownRows = Math.ceil(cells / rows.columns)
  const first = rows.first * rows.columns
  const last = Math.min(cells, (rows.last + 1) * rows.columns)
  const at = (i: number) => (page && i >= page.offset ? page.page.models[i - page.offset] : undefined)

  const cell = (i: number): ReactNode => {
    if (i === total) return manages ? <ImportCell key="import" view={view} /> : null
    const m = at(i)
    if (!m) return <div key={i} className={view === 'grid' ? 'model-cell waiting' : 'model-line waiting'} />
    const props = { model: m, names, selected: selected.has(m.id), onSelect: () => toggle(m), onDragStart: startDrag(m), onEngines }
    return view === 'grid' ? <ModelTile key={m.id} {...props} /> : <ModelLine key={m.id} {...props} />
  }

  const updatable = manages && library.models.some((m) => m.source.siteId)
  const checkUpdates = () => {
    setChecking(true)
    void act.sites.checkUpdates().finally(() => setChecking(false))
  }
  const ownersOnly = { disabled: blockedTip('owner', OWNERS_LIBRARY), badge: BLOCKED.owner }
  const bar = (
    <div className="models-bar">
      <span
        className={folded ? 'models-search folded' : 'models-search'}
        data-tip={folded ? '搜索模型' : undefined}
        onFocus={() => setSearching(true)}
        onBlur={() => setSearching(false)}
      >
        <SearchField ref={searchField} label="搜索模型" placeholder="名字、触发词、备注" value={text} onChange={search} />
      </span>
      <Choice
        value={view}
        options={[
          { value: 'grid', label: '网格' },
          { value: 'list', label: '列表' },
        ]}
        onChange={(v) => act.savePreferences(store, { modelsView: v as 'grid' | 'list' })}
      />
      <MenuChip label={SORTS[sort]} title="排序">
        {(close) =>
          Object.entries(SORTS).map(([value, label]) => (
            <MenuItem
              key={value}
              picked={value === sort}
              onPick={() => {
                close()
                act.savePreferences(store, { modelsSort: value as ModelSearch['sort'] })
              }}
            >
              {label}
            </MenuItem>
          ))
        }
      </MenuChip>
      {inHead ? (
        <IconMenu label="更多" icon={<More />}>
          {(close) => {
            const closing = (run: () => void) => () => {
              close()
              run()
            }
            return (
              <>
                <MenuAction
                  icon={<Check />}
                  label="全选"
                  {...(total === 0 && { disabled: '没有可选的模型' })}
                  onPick={closing(() => void selectAll())}
                />
                <MenuAction
                  icon={<FolderOpen />}
                  label="导入文件夹"
                  {...(!manages && ownersOnly)}
                  onPick={closing(() => void act.models.importPaths('folder'))}
                />
                <MenuAction
                  icon={<Import />}
                  label="导入模型文件"
                  {...(!manages && ownersOnly)}
                  onPick={closing(() => void act.models.importPaths('file'))}
                />
                <MenuAction
                  icon={<Again />}
                  label="重新扫描模型文件夹"
                  {...(manages ? library.busy && { disabled: '正在扫描模型文件夹' } : ownersOnly)}
                  onPick={closing(() => void act.models.rescan(true))}
                />
                {updatable && (
                  <MenuAction
                    icon={<Updates />}
                    label="检查更新"
                    {...(checking && { disabled: '正在检查更新' })}
                    onPick={closing(checkUpdates)}
                  />
                )}
              </>
            )
          }}
        </IconMenu>
      ) : (
        <>
          <IconButton label="全选" disabled={total === 0} onClick={() => void selectAll()}>
            <Check />
          </IconButton>
          {manages ? (
            <>
              <IconButton label="导入文件夹" name="导入文件夹" onClick={() => void act.models.importPaths('folder')}>
                <Plus />
              </IconButton>
              <IconButton label="导入模型文件" onClick={() => void act.models.importPaths('file')}>
                <Import />
              </IconButton>
              <IconButton label="重新扫描模型文件夹" disabled={library.busy} onClick={() => void act.models.rescan(true)}>
                <Again />
              </IconButton>
            </>
          ) : (
            <>
              <OwnerOnly look="icon-button named" label="导入文件夹">
                <Plus />
                <span className="button-name">导入文件夹</span>
              </OwnerOnly>
              <OwnerOnly look="icon-button" label="导入模型文件">
                <Import />
              </OwnerOnly>
              <OwnerOnly look="icon-button" label="重新扫描模型文件夹">
                <Again />
              </OwnerOnly>
            </>
          )}
          {updatable && (
            <IconButton label={checking ? '正在检查更新' : '检查更新'} disabled={checking} onClick={checkUpdates}>
              <Updates />
            </IconButton>
          )}
        </>
      )}
      {library.busy && <Status tone="info">扫描中</Status>}
      {page && manages && <Disk page={page.page} />}
    </div>
  )

  return (
    <div className="models">
      <img
        ref={dragImage}
        src={TRANSPARENT_PIXEL}
        alt=""
        aria-hidden="true"
        draggable={false}
        style={{ position: 'fixed', width: 1, height: 1, opacity: 0, pointerEvents: 'none' }}
      />
      {inHead ? createPortal(bar, inHead) : bar}
      {/* An empty library has nothing to narrow: its ways in take the whole width. */}
      <div className={empty ? 'models-main no-facets' : 'models-main'}>
        {page && !empty && (
          <FacetColumn
            page={page.page}
            facets={facets}
            names={names}
            onChange={filter}
            onUnrecognised={() => {
              setUnrecognised(true)
              setRevealed((n) => n + 1)
            }}
          />
        )}
        <div className="models-results">
          {result === null && <p className="models-note">正在读取模型库…</p>}
          {result && 'error' in result && (
            <>
              <p className="models-note bad">
                {result.error.message}
                <button className="link" onClick={() => setTries(tries + 1)}>
                  重试
                </button>
              </p>
              <Said text={result.error.detail} />
            </>
          )}
          {empty && <EmptyLibrary store={store} onOffered={() => jump(store, OFFERED)} />}
          {manages && !empty && <EngineForImported store={store} />}
          {page && total === 0 && filtered && (
            <p className="models-note">
              没有符合条件的模型。
              <button
                className="link"
                onClick={() => {
                  search('')
                  setFacets({})
                }}
              >
                清除筛选
              </button>
            </p>
          )}
          <div ref={listRef} className="models-window" style={{ height: page ? shownRows * layout.row : 0 }}>
            {page && (
              <div
                className={view === 'grid' ? 'models-grid' : 'models-list'}
                style={{
                  transform: `translateY(${rows.first * layout.row}px)`,
                  gridTemplateColumns: `repeat(${rows.columns}, minmax(0, 1fr))`,
                }}
              >
                {Array.from({ length: Math.max(0, last - first) }, (_, k) => cell(first + k))}
              </div>
            )}
          </div>
          {selected.size > 0 && (
            <SelectionBar
              store={store}
              models={[...selected.values()]}
              machines={[...names.machines.values()]}
              uses={names.uses}
              onChanged={() => setTries((t) => t + 1)}
              onClear={() => setSelected(new Map())}
            />
          )}
          {page && (page.page.facets.state.unrecognised ?? 0) > 0 && (
            <Unrecognised
              ref={unrecognisedRef}
              store={store}
              text={text}
              families={names.families}
              count={page.page.facets.state.unrecognised ?? 0}
              open={unrecognised}
              onToggle={() => setUnrecognised(!unrecognised)}
            />
          )}
          {manages && <Folders store={store} disk={page?.page.disk.folders} offers={result !== null && !empty} />}
          {manages && <Held store={store} />}
        </div>
      </div>
    </div>
  )
}

/** The share of its disk below which the library's part of the bar is too thin to see. */
const SEEN_SHARE = 0.01

/**
 * How much the library takes, in all and by kind, out of the disk its downloads go to: against its own total the bar
 * would always be full. A part too thin to see would read as a bar at nothing, so the figure stands alone then.
 */
function Disk({ page }: { page: ModelsPage }) {
  const disk = useDisk()
  const kinds = Object.entries(page.disk.kinds) as [ModelKind, number][]
  const total = kinds.reduce((sum, [, n]) => sum + n, 0)
  if (!total || !disk) return null
  // The figures are said here too: on the place's heading line the bar shows alone (shell.css).
  const tip = `占用 ${bytes(total)}，下载位置所在磁盘共 ${bytes(disk.total)}`
  if (total < disk.total * SEEN_SHARE)
    return (
      <span className="models-disk alone" data-tip={tip}>
        <Stat label="占用" mono>
          {bytes(total)}
        </Stat>
      </span>
    )
  const tone = (k: ModelKind): Tone => (k === 'model' ? 'accent' : k === 'video' ? 'video' : k === 'lora' ? 'info' : 'neutral')
  return (
    <span className="models-disk" data-tip={tip}>
      <Meter
        label="占用"
        valueText={`${bytes(total)} / ${bytes(disk.total)}`}
        max={disk.total}
        segments={kinds.sort(([, a], [, b]) => b - a).map(([k, n]) => ({ value: n, tone: tone(k) }))}
      />
    </span>
  )
}

/**
 * Whether a backend can run on its machine: a build of its engine is installed there, or its plugin recommends one for
 * that machine's GPU, which it does for none that cannot run there (MOSS's CUDA builds without an NVIDIA GPU). One that
 * has no builds, as its engine is a Python environment, can unless its plugin says otherwise; one that could not list
 * its builds is not one of them.
 */
const runsThere = (b: BackendInfo['backends'][number]) => {
  const builds = engineBuilds(b)
  if (!builds.length) return !b.library?.problem && !b.library?.unsupported
  return builds.some((i) => i.recommended || i.state === 'installed' || i.state === 'update')
}

// A downloadable choice can be listed before its file exists. It is not an engine-held workflow to remove.
export const withoutFile = (m: BackendModel) => m.file === undefined && m.fileName === undefined && m.offer === undefined

/** Index the catalog once for a list, rather than looking through every model for every offer. */
function heldIndex(models: BackendInfo['models']) {
  const held = new Set<string>()
  for (const m of models) if (withoutFile(m)) held.add(itemOffered(m.backend, m.id))
  return held
}

/**
 * Whether item `i` of backend `b`'s library is a model its catalog lists with no file, which the library's list
 * therefore does not hold, such as a ComfyUI workflow dropped onto the canvas: its row is where it is removed. So is one
 * a member brought that is not offered here (`unoffered`), which the owner manages though no model chooser lists it.
 */
export const heldBy = (b: BackendSummary, models: BackendInfo['models'] | ReadonlySet<string>, i: LibraryItem) =>
  !!b.unoffered?.includes(i.id) ||
  (Array.isArray(models) ? models.some((m) => m.backend === b.id && m.id === i.id && withoutFile(m)) : models.has(itemOffered(b.id, i.id)))

/**
 * The model files a backend offers, other than its engine's builds and node packs, which its card holds, and the
 * models it holds itself (`Held`): none from one that cannot run on its machine, whose models nothing there could run.
 */
const offeredItems = (b: BackendSummary, models: ReadonlySet<string>) =>
  runsThere(b) ? (b.library?.items.filter((i) => i.kind !== 'engine' && i.kind !== 'node' && !heldBy(b, models, i)) ?? []) : []

/**
 * An empty library, and the ways in: the models the backends recommend, in 获取模型; a folder of models imported where
 * it is; and each other tool's models folder found on this machine, shared where it is.
 */
function EmptyLibrary({ store, onOffered }: { store: Store; onOffered(): void }) {
  const found = useStore(store, (s) => s.models.found)
  const info = useStore(store, (s) => s.backend)
  const offers = useMemo(() => {
    const held = heldIndex(info.models)
    return info.backends.some((b) => offeredItems(b, held).length > 0)
  }, [info])
  const server = useStore(store, (s) => s.server !== undefined)
  const manages = useContext(Manages)
  if (!manages)
    return (
      <Empty title="服务器上还没有模型" text="在「获取模型」中找到模型后请求下载，所有者批准后加入模型库。">
        <OwnerOnly look="pill">导入文件夹</OwnerOnly>
      </Empty>
    )
  return (
    <Empty title="模型库还是空的" text={`下载推荐模型，或导入${server ? '服务器上' : '本机'}已有的模型文件夹。`}>
      {offers && (
        <button className="pill primary" onClick={onOffered}>
          下载推荐模型
        </button>
      )}
      <button className="pill" onClick={() => void act.models.importPaths('folder')}>
        导入文件夹
      </button>
      {found.length > 0 && (
        <ul className="models-found" aria-label="在本机找到的模型文件夹">
          {found.map((f) => (
            <li key={f.path}>
              <span className="library-name">
                <Chip>{f.tool}</Chip>
                <span className="path">{f.path}</span>
              </span>
              <button className="pill" aria-label={`共用 ${f.path}`} onClick={() => void act.models.import([f.path])}>
                共用
              </button>
            </li>
          ))}
        </ul>
      )}
    </Empty>
  )
}

/**
 * While no engine here can generate, the engine not installed that lists the most of the model files brought in: one
 * action installs it for all of them, with what it downloads. Of engines that list as many, the one recommended for
 * this machine comes first. None while an engine here can, or none lists a file.
 */
export function EngineForImported({ store }: { store: Store }) {
  const info = useStore(store, (s) => s.backend)
  const envs = useStore(store, (s) => s.envs)
  const engines = new Set(info.backends.filter((b) => !b.cloud).map((b) => b.id))
  if (runnableModels(info).some((m) => engines.has(m.backend))) return null
  const offers = info.backends.flatMap((b) => {
    if (b.cloud || b.machine !== undefined) return []
    const own = envsOf(b, envs)
    const fetch = engineState(b, own) === 'absent' ? engineInstall(b, own) : null
    const count = info.models.filter((m) => m.backend === b.id && m.file !== undefined).length
    return fetch && count > 0 ? [{ b, fetch, count, first: recommends(b, own) }] : []
  })
  const [best] = offers.sort((x, y) => y.count - x.count || Number(y.first) - Number(x.first))
  if (!best) return null
  const name = best.b.ownName ?? best.b.name
  return (
    <p className="engine-offer">
      这 {best.count} 个模型可用 {name} 运行
      <button className="pill" onClick={best.fetch.install}>
        <span>安装 {name}</span>
        {best.fetch.bytes > 0 && <span className="ui-mono">{bytes(best.fetch.bytes)}</span>}
      </button>
    </p>
  )
}

/** The last cell: bringing in a folder of models where it is. */
const ImportCell = ({ view }: { view: 'grid' | 'list' }) => (
  <button
    type="button"
    className={view === 'grid' ? 'model-cell model-import' : 'model-line model-import'}
    onClick={() => void act.models.importPaths('folder')}
  >
    <span aria-hidden="true">＋</span>
    导入文件夹
  </button>
)

/** Why what the bar does to files cannot be done to a selection of platforms' models alone. */
const NOT_HERE = '云端模型不在本机'

/** The library's folders a model can be moved into: not one missing, nor a file imported on its own. */
const intoFolders = (folders: ModelFolder[]) =>
  folders.filter((f) => !f.problem && !Object.hasOwn(MODEL_FORMATS, /\.[^./\\]+$/.exec(f.path)?.[0].toLowerCase() ?? ''))

/**
 * What the selected models can have done to them together, with deleting confirmed first. `onChanged` follows a change
 * the library does not announce, a favourite.
 */
function SelectionBar({
  store,
  models,
  machines,
  uses,
  onChanged,
  onClear,
}: {
  store: Store
  models: LibraryModel[]
  machines: MachineInfo[]
  uses: Names['uses']
  onChanged(): void
  onClear(): void
}) {
  const [confirming, setConfirming] = useState(false)
  const [deleteFiles, setDeleteFiles] = useState(false)
  const manages = useContext(Manages)
  const { folders } = useStore(store, (s) => s.models)
  const ids = models.map((m) => m.id)
  const one = models.length === 1 ? models[0] : undefined
  const details = useRef<HTMLDivElement>(null)
  const id = one?.id
  useEffect(() => {
    if (id && store.state.place.model === id) details.current?.focus()
  }, [store, id])
  // A platform's model has no file to move, read again or delete; it can only be a favourite.
  const files = models.filter((m) => m.source !== 'cloud')
  const local = files.map((m) => m.id)
  const cloud = models.length - files.length
  const using = projectsUsing(files, uses)
  const own = folders.find((f) => f.own)?.path
  // Deleting a model the app downloaded deletes its files anyway: the switch would change nothing.
  const downloaded = own !== undefined && files.every((m) => m.locations.every((p) => within(p, own)))
  const favourite = models.every((m) => m.favourite)
  // A person's stars are their own, on a server too, where the rest of the library is its owner's.
  const star = (
    <IconButton label={favourite ? '取消收藏' : '收藏'} onClick={() => void act.models.favourite(ids, !favourite).then(onChanged)}>
      <Heart filled={favourite} />
    </IconButton>
  )
  const into = intoFolders(folders)
  // What a machine can be given: a model the library has an entry for, which a platform's or one downloading has not.
  const movable = models.filter((m) => m.source !== 'cloud' && m.entry)
  return (
    <div className="models-selection">
      {one && (
        <div key={one.id} ref={details} className="ui-card models-details" role="region" aria-label={`${one.name}的模型详情`} tabIndex={0}>
          {one.source === 'cloud' ? <CloudDetails store={store} model={one} /> : <LocalDetails store={store} model={one} />}
          <ModelFacts store={store} id={one.id} file={one.entry} />
        </div>
      )}
      <div className="ui-card models-selection-bar" role="toolbar" aria-label="选中的模型">
        {confirming ? (
          <>
            <span className="models-selection-text">
              {downloaded
                ? `删除选中的 ${local.length} 个模型？文件会被删除。`
                : `删除选中的 ${local.length} 个模型？应用下载的文件会被删除，其他文件夹中的只从模型库移除。`}
              {cloud > 0 && `选中的 ${cloud} 个云端模型不受影响。`}
              {using.length > 0 && `${projectList(using)}仍在使用，删除后其中的图会缺少模型。`}
            </span>
            {!downloaded && (
              <label className="models-switch">
                <Switch checked={deleteFiles} label="同时删除原文件" onChange={setDeleteFiles} />
                同时删除原文件
              </label>
            )}
            <button
              className="link bad"
              onClick={() => {
                void act.models.remove(files, deleteFiles && !downloaded, own)
                setConfirming(false)
                onClear()
              }}
            >
              确认删除
            </button>
            <button className="link quiet-link" onClick={() => setConfirming(false)}>
              取消
            </button>
          </>
        ) : !manages ? (
          <>
            <span className="models-selection-text">
              已选
              <CountBadge count={ids.length} />
            </span>
            {star}
            <OwnerOnly look="icon-button" label="重新读取资料">
              <Again />
            </OwnerOnly>
            <OwnerOnly look="icon-button" label="移动到文件夹">
              <FolderOpen />
            </OwnerOnly>
            <OwnerOnly look="icon-button" label="删除">
              <Trash />
            </OwnerOnly>
            <IconButton label="取消选择" onClick={onClear}>
              <Close />
            </IconButton>
          </>
        ) : (
          <>
            <span className="models-selection-text">
              已选
              <CountBadge count={ids.length} />
            </span>
            {star}
            {local.length ? (
              <IconButton label="重新读取资料" onClick={() => void act.models.refresh(local)}>
                <Again />
              </IconButton>
            ) : (
              <Unavailable look="icon-button" reason="unsupported" label="重新读取资料" why={NOT_HERE}>
                <Again />
              </Unavailable>
            )}
            {!local.length ? (
              <Unavailable look="icon-button" reason="unsupported" label="移动到文件夹" why={NOT_HERE}>
                <FolderOpen />
              </Unavailable>
            ) : into.length ? (
              <IconMenu label="移动到文件夹" icon={<FolderOpen />} menuClass="models-menu">
                {(close) =>
                  into.map((f) => (
                    <MenuAction
                      key={f.path}
                      icon={<FolderOpen />}
                      label={f.path}
                      hint={f.own ? '应用下载' : f.tool}
                      onPick={() => {
                        close()
                        void act.models.move(
                          files,
                          f.path,
                          into.map((i) => i.path),
                        )
                      }}
                    />
                  ))
                }
              </IconMenu>
            ) : (
              <IconButton label="移动到文件夹" disabled onClick={() => undefined}>
                <FolderOpen />
              </IconButton>
            )}
            {machines.length > 0 && movable.length > 0 && (
              <IconMenu label="下载到…" icon={<Download />} menuClass="models-menu">
                {(close) => <DownloadTo models={movable} machines={machines} close={close} />}
              </IconMenu>
            )}
            {local.length ? (
              <IconButton label="删除" onClick={() => setConfirming(true)}>
                <Trash />
              </IconButton>
            ) : (
              <Unavailable look="icon-button" reason="unsupported" label="删除" why={NOT_HERE}>
                <Trash />
              </Unavailable>
            )}
            <IconButton label="取消选择" onClick={onClear}>
              <Close />
            </IconButton>
          </>
        )}
      </div>
    </div>
  )
}

/**
 * The machines `models` can be got onto, each with its state, its rate and its disk's free space once they are there
 * and the worker's reserve is kept; one that holds them all or has no room for them with that reserve cannot be picked,
 * as the kernel would refuse it. A model the library knows where it came from the
 * machine downloads itself; any other is sent from this machine.
 */
export function DownloadTo({ models, machines, close }: { models: LibraryModel[]; machines: MachineInfo[]; close(): void }) {
  const places = machines.map((m): Place => {
    const need = models.filter((x) => !x.machines.some((p) => p.machine === m.id && p.present))
    const send = (x: LibraryModel) =>
      (x.entry && sourceOf(x.entry) !== undefined ? api.machineDownload(m.id, x.id) : api.machineUpload(m.id, x.id)).catch(act.failed)
    return {
      id: m.id,
      name: m.name,
      chips: <MachineChips m={m} />,
      ...(m.disk ? { after: m.disk.free - RESERVE - need.reduce((sum, x) => sum + x.size, 0) } : {}),
      ...(need.length ? {} : { held: '已存在' }),
      pick: () => need.forEach((x) => void send(x)),
    }
  })
  return <PlaceMenu places={places} close={close} />
}

/**
 * Where a model file backend `backend` offers can be downloaded to: this machine, with what its library's disk keeps
 * free once the download is there, and each connected machine whose worker runs the backend too, which downloads it
 * itself, keeping its reserve (`takes`). The size is what downloading it fetches (`LibraryItem.size`), what it needs
 * with it. Nothing starts until a place is picked.
 */
function OfferedTo({
  item,
  backend,
  backends,
  machines,
  close,
}: {
  item: LibraryItem
  backend: string
  backends: BackendInfo['backends']
  machines: MachineInfo[]
  close(): void
}) {
  const disk = useDisk()
  const size = item.size ?? 0
  const here: Place = {
    id: 'here',
    name: '本机',
    chips: <Chip>本机</Chip>,
    ...(disk ? { after: disk.free - size } : {}),
    pick: () => void act.library.download(item.id, backend),
  }
  // Each machine's own library says what downloading there fetches, as it may hold some of what the model needs.
  const remote = machines.flatMap((m): Place[] => {
    const there = `${backend}@${m.id}`
    if (!takes(m, backend)) return []
    const theirs = backends.find((b) => b.id === there)?.library?.items.find((i) => i.id === item.id)
    const state = theirs?.state
    const held = state === 'downloading' ? '下载中' : state === 'installed' || state === 'update' ? '已存在' : undefined
    return [
      {
        id: m.id,
        name: m.name,
        chips: <MachineChips m={m} />,
        ...(m.disk ? { after: m.disk.free - RESERVE - (theirs?.size ?? size) } : {}),
        ...(held ? { held } : {}),
        pick: () => void act.library.download(item.id, there),
      },
    ]
  })
  return <PlaceMenu places={[here, ...remote]} close={close} />
}

/** The disk this machine's library downloads to, read once on mount; null until it is read, or when it cannot be. */
function useDisk(asked = true) {
  const [disk, setDisk] = useState<{ free: number; total: number } | null>(null)
  useEffect(() => {
    // The library's disk is its machine's, which only its owner is told of.
    if (!asked) return
    let gone = false
    void act.downloads.disk().then((d) => !gone && setDisk(d))
    return () => {
      gone = true
    }
  }, [asked])
  return disk
}

/** Whether machine `m` can download a model file of backend `backend` now: it is connected and its worker runs that backend. */
const takes = (m: MachineInfo, backend: string) => m.state.state === 'connected' && m.engines.some((e) => e.id === `${backend}@${m.id}`)

/**
 * A place the 下载到 menu offers: its chips and the room left there once the download is in; `held` says it has it
 * already or is getting it, `away` why it takes nothing now.
 */
interface Place {
  /** A machine's id, `here` for this one. */
  id: string
  name: string
  chips: ReactNode
  after?: number
  held?: string
  away?: string
  pick(): void
}

const MachineChips = ({ m }: { m: MachineInfo }) => (
  <>
    <MachineChip m={m} />
    <RateChip m={m} />
  </>
)

/**
 * The 下载到 menu, of the places alone: what is downloaded is the row's 大小. A place with too little room left cannot
 * be picked, as the download would fail on a full disk.
 */
function PlaceMenu({ places, close }: { places: Place[]; close(): void }) {
  return (
    <>
      <div className="menu-head">下载到</div>
      {places.map((p) => {
        const why = p.held ?? (p.after !== undefined && p.after < 0 ? `空间不足 ${bytes(-p.after)}` : p.away)
        return (
          <button
            key={p.id}
            className="menu-item download-to"
            role="menuitem"
            aria-label={p.name}
            disabled={why !== undefined}
            onClick={() => {
              close()
              p.pick()
            }}
          >
            <span className="place-name">{p.chips}</span>
            {why ? (
              <span className="quiet-inline">{why}</span>
            ) : (
              p.after !== undefined && (
                <Stat label="下载后剩余" mono>
                  {bytes(p.after)}
                </Stat>
              )
            )}
          </button>
        )
      })}
    </>
  )
}

/** The files nothing could name, folded under the grid, each with what the person says it is. */
function Unrecognised({
  ref,
  store,
  text,
  families,
  count,
  open,
  onToggle,
}: {
  ref: RefObject<HTMLElement | null>
  store: Store
  text: string
  families: Names['families']
  count: number
  open: boolean
  onToggle(): void
}) {
  const library = useStore(store, (s) => s.models)
  const [models, setModels] = useState<LibraryModel[] | { error: Worded } | null>(null)
  useEffect(() => {
    if (!open) return
    let current = true
    act.models.query({ text, facets: { state: ['unrecognised'] }, limit: 1000 }).then(
      (page) => current && setModels(page.models),
      (error: unknown) => current && setModels({ error: act.wordsOf(error) }),
    )
    return () => {
      current = false
    }
  }, [open, text, library])
  return (
    <section ref={ref} className="models-unrecognised">
      <button type="button" className="models-fold" aria-expanded={open} onClick={onToggle}>
        <StatusDot tone="neutral" />
        未识别的文件
        <CountBadge count={count} />
      </button>
      {open && (
        <div className="ui-card models-unrecognised-body">
          <p>无法识别这些文件。选择种类和基础模型后即可列出。</p>
          {models === null && <p>正在读取…</p>}
          {models && 'error' in models && (
            <>
              <p className="bad">{models.error.message}</p>
              <Said text={models.error.detail} />
            </>
          )}
          {Array.isArray(models) && models.map((m) => <TypeForm key={m.id} model={m} families={families} />)}
        </div>
      )}
    </section>
  )
}

/** One unrecognised file and the form that says what kind and family it is. */
function TypeForm({ model, families }: { model: LibraryModel; families: Names['families'] }) {
  const manages = useContext(Manages)
  const [kind, setKind] = useState<ModelKind>('model')
  const [base, setBase] = useState('')
  return (
    <div className="model-type">
      <div className="model-type-text">
        <span className="model-name">{model.name}</span>
        <span className="path">{model.locations[0]}</span>
      </div>
      <span className="ui-mono model-size">{bytes(model.size)}</span>
      <select className="pref-input" aria-label="种类" value={kind} onChange={(e) => setKind(e.target.value as ModelKind)}>
        {Object.entries(KINDS).map(([k, label]) => (
          <option key={k} value={k}>
            {label}
          </option>
        ))}
      </select>
      <select className="pref-input" aria-label="基础模型" value={base} onChange={(e) => setBase(e.target.value)}>
        <option value="">未知</option>
        {[...families].map(([id, label]) => (
          <option key={id} value={id}>
            {label}
          </option>
        ))}
      </select>
      {manages ? (
        <button className="link" onClick={() => void act.models.setType(model.id, { kind, ...(base ? { architecture: base } : {}) })}>
          保存
        </button>
      ) : (
        <OwnerOnly look="link">保存</OwnerOnly>
      )}
    </div>
  )
}

/**
 * The folders the library reads, with the disk each takes, and, with `offers`, other tools' folders found to share and
 * 导入文件夹, both of which an empty library's page offers itself.
 */
function Folders({ store, disk, offers }: { store: Store; disk: Record<string, number> | undefined; offers: boolean }) {
  const { folders, found } = useStore(store, (s) => s.models)
  return (
    <Group title="模型文件夹" note="导入仅记录位置，不复制文件。其他工具的模型文件夹可直接共用。">
      <ul className="library">
        {folders.map((f) => (
          <li key={f.path} className="library-item">
            <div className="library-text">
              <span className="library-name">
                {f.own ? <Chip tone="accent">应用下载</Chip> : f.former ? <Chip>原位置</Chip> : f.tool && <Chip>{f.tool}</Chip>}
                <span className="path">{f.path}</span>
              </span>
              {f.problem ? (
                <small className="bad">{f.problem}</small>
              ) : (
                <span className="library-facts">
                  <Stat label="模型" mono>
                    {f.count ?? '…'}
                  </Stat>
                  {disk?.[f.path] !== undefined && (
                    <Stat label="占用" mono>
                      {bytes(disk[f.path])}
                    </Stat>
                  )}
                </span>
              )}
            </div>
            <span className="links">
              <Reveal path={f.path} link="link quiet-link" />
              {f.own ? (
                <button className="link quiet-link" onClick={() => void act.models.downloadInto()}>
                  改位置
                </button>
              ) : (
                <button className="link quiet-link" onClick={() => void act.models.forget(f)}>
                  移除
                </button>
              )}
            </span>
          </li>
        ))}
        {offers &&
          found.map((f) => (
            <li key={f.path} className="library-item found-folder">
              <div className="library-text">
                <span className="library-name">
                  <Chip>{f.tool}</Chip>
                  <span className="path">{f.path}</span>
                </span>
                <Status tone="neutral">未共用</Status>
              </div>
              <span className="links">
                <button className="link" onClick={() => void act.models.import([f.path])}>
                  共用
                </button>
              </span>
            </li>
          ))}
      </ul>
      {offers && (
        <Foot>
          <button className="link" onClick={() => void act.models.importPaths('folder')}>
            导入文件夹
          </button>
        </Foot>
      )}
    </Group>
  )
}

/** Only a revision declared more than once can have alternatives. No recipes or measurements until it opens. */
function comparableRows(info: BackendInfo) {
  const revisions = new Map<string, number>()
  for (const b of info.backends) {
    if (!b.local) continue
    for (const v of b.variants ?? []) revisions.set(v.revision, (revisions.get(v.revision) ?? 0) + 1)
  }
  const groups = new Map<string, { options: EngineOption[]; option: EngineOption }>()
  for (const [revision, count] of revisions) {
    if (count < 2) continue
    const options = revisionOptions(info, revision, [])
    if (options.length < 2) continue
    for (const option of options) {
      const id = option.item?.id ?? option.model?.id
      if (id !== undefined) groups.set(itemOffered(option.backend.id, id), { options, option })
    }
  }
  return groups
}

const downloadable = (option: EngineOption) => option.state !== 'ready' && option.state !== 'blocked'

/** A transfer can turn a download into a held model, moving the row to a different tab. */
function useModelRows(store: Store, held: boolean) {
  const info = useStore(store, (s) => s.backend)
  const saved = useMemo(() => heldIndex(info.models), [info.models])
  const groups = useMemo(() => comparableRows(info), [info])
  const own = useState<string>()
  const [open, select] = useContext(Comparing) ?? own
  const from = open && groups.get(open)
  const active = from && (!from.option.item || heldBy(from.option.backend, saved, from.option.item) === held) && from.options
  const row = useOfferRow(store, info.backends, !held || !!active)
  const compare = (b: BackendSummary, item: LibraryItem) => {
    if (item.kind !== 'model' || !groups.size) return
    const key = itemOffered(b.id, item.id)
    const group = groups.get(key)
    if (!group) return
    return {
      toggle: () => select(open === key ? undefined : key),
      panel: open === key && <LocalOptions store={store} options={group.options} current={group.option} row={row} />,
      inPanel: active === group.options && downloadable(group.option),
    }
  }
  return { info, saved, compare, row }
}

/**
 * The models each backend holds itself, which no file of the library is: removing one deletes it from the backend, and
 * a card that still uses it shows the model missing.
 */
export function Held({ store }: { store: Store }) {
  const { info, saved, compare } = useModelRows(store, true)
  const [reading, setReading] = useState(() => (store.state.place.model ? store.state.place.setting : undefined))
  return info.backends.map((b) => {
    const items = b.library?.items.filter((i) => heldBy(b, saved, i)) ?? []
    return (
      items.length > 0 && (
        <Group
          key={b.id}
          title={
            <>
              引擎保存的模型
              <Chip>{b.name}</Chip>
            </>
          }
          note={`「${b.name}」自己保存的模型，不在模型文件夹里。移除后，用到它的卡片显示缺少模型。`}
        >
          <ul className="library">
            {items.map((item) => {
              const key = itemOffered(b.id, item.id)
              const facts =
                item.kind === 'model' && saved.has(key)
                  ? {
                      toggle: () => setReading(reading === key ? undefined : key),
                      panel: reading === key && <ModelFacts store={store} id={item.id} backend={b.id} />,
                    }
                  : undefined
              return <LibraryRow key={item.id} item={item} backend={b.id} removes facts={facts} comparison={compare(b, item)} />
            })}
          </ul>
        </Group>
      )
    )
  })
}

/** The toolbox and 获取模型 use the same file, disk and runtime checks, even before an engine is installed. */
export function useLocalOffer(store: Store, enabled: boolean) {
  const manages = useStore(store, (s) => holds(s, 'admin'))
  const online = useStore(store, (s) => s.online)
  const envs = useStore(store, (s) => s.envs)
  const models = useStore(store, (s) => s.backend.models)
  const disk = useDisk(enabled && manages && online)
  const byOffer = useMemo(() => {
    const index = new Map<string, BackendModel>()
    for (const m of models) {
      if (m.unfit || m.licence) index.set(itemOffered(m.backend, m.offer ?? m.id), m)
    }
    return index
  }, [models])
  return (b: BackendSummary, item: LibraryItem, need = remainingDownload(item)) => {
    const model = byOffer.get(itemOffered(b.id, item.id))
    const python = item.setup?.python
    const localEnv = python && !b.machine && manages
    const environment = localEnv ? envs.find((e) => e.id === python && runsOn(e.plugin, e.backend, b)) : undefined
    const unavailable =
      b.library?.unsupported ??
      model?.unfit ??
      (!b.ready && !runsThere(b) ? (b.library?.problem ?? '没有适合本机的引擎版本') : undefined) ??
      (!online ? '连接已断开，请重新连接后安装' : localEnv && !environment ? '找不到运行环境，请在「引擎与平台」检查插件' : undefined)
    return {
      item: !item.licence && model?.licence ? { ...item, licence: model.licence } : item,
      backend: b.id,
      environment,
      unavailable,
      short: disk && need !== undefined && need > disk.free ? need - disk.free : undefined,
    }
  }
}

/** Another edition of a model is the very same download as in 获取模型, with the same disk and permission checks. */
function useOfferRow(store: Store, backends: BackendInfo['backends'], enabled: boolean) {
  const manages = useStore(store, (s) => holds(s, 'admin'))
  const requests = useStore(store, (s) => holds(s, 'own') && !!s.serverState?.view)
  const local = useLocalOffer(store, enabled)
  const asks = useContext(Asks)
  const asked = useAsked(store)
  // The person's own request of an item of the server's engine `b`, which the worker knows by its own id for `b`.
  const askedOf = (b: (typeof backends)[number], item: string) =>
    b.machine === SERVER_MACHINE ? asked(itemOffered(b.id.slice(0, -`@${SERVER_MACHINE}`.length), item)) : undefined
  // With remote machines off, nothing offers one.
  const on = useStore(store, (s) => enabled && s.preferences.remoteMachines)
  const { machines } = useMachines(store, on)
  const remote = on ? (machines?.machines ?? []) : []
  return (b: BackendSummary, item: LibraryItem, option?: EngineOption) => {
    return {
      ...local(b, item, option?.remainingBytes),
      member: manages ? undefined : { asks, asked: askedOf(b, item.id) },
      ...(!manages && !requests && { unavailable: '请联系所有者安装模型' }),
      ...(!option &&
        remote.some((m) => takes(m, b.id)) && {
          downloadTo: (close: () => void) => <OfferedTo item={item} backend={b.id} backends={backends} machines={remote} close={close} />,
        }),
    }
  }
}

/**
 * The model files each backend offers to download into the library, whichever runs pictures: its engine builds and
 * node packs are on its card in 引擎与平台. 下载 asks where (OfferedTo) only while a machine can take it too; with this
 * machine alone it starts at once, as its row already says the size, unless this machine's disk has too little room.
 */
export function Offered({ store }: { store: Store }) {
  const { info, saved, compare, row } = useModelRows(store, false)
  const { backends } = info
  const envs = useStore(store, (s) => s.envs)
  const server = useStore(store, (s) => s.server !== undefined)
  const offers = backends.map((b) => ({ b, items: offeredItems(b, saved) })).filter(({ items }) => items.length > 0)
  // 推荐 goes only to the model of the start recommended on the backend's machine, as the empty canvas offers it; what a
  // plugin recommends besides, such as the text encoder its model downloads with, is not a way to start.
  const startOf = (b: (typeof backends)[number]) => {
    const start = localStart(backends, envs, b.machine)
    return start?.backend.id === b.id ? start.model?.id : undefined
  }
  // On a server's page every engine is the server's, so its own name says which, without （服务器）.
  const nameOf = (b: (typeof backends)[number]) => (server && b.machine === SERVER_MACHINE ? (b.ownName ?? b.name) : b.name)
  return offers.map(({ b, items }) => {
    const start = startOf(b)
    return (
      <Group
        key={b.id}
        title={
          <>
            可下载
            <Chip>{nameOf(b)}</Chip>
          </>
        }
        note={`「${nameOf(b)}」推荐的模型，下载后加入模型库。`}
      >
        <ul className="library">
          {items.map((item) => (
            <LibraryRow key={item.id} {...row(b, item)} recommended={item.id === start} comparison={compare(b, item)} />
          ))}
        </ul>
      </Group>
    )
  })
}

/**
 * 新建图片: a picture drafted with `model` in the middle of the canvas, as dragging it there does; none for one that drafts
 * nothing. A model that cannot run here is greyed in place with its state, as on its card, as its picture could not run.
 */
function NewPicture({ store, model, standing }: { store: Store; model: LibraryModel; standing: ModelStanding }) {
  const backend = useStore(store, (s) => s.backend)
  const dragged = draggedOf(model, backend)
  if (isBlocked(standing.state) && (dragged || standing.state === 'unsupported'))
    return (
      <Unavailable look="pill primary" reason={standing.state} {...(standing.why ? { why: standing.why } : {})}>
        新建图片
      </Unavailable>
    )
  if (!dragged) return null
  if (standing.state === 'partial')
    return (
      <Unavailable look="pill primary" reason="unsupported" why={standing.why ?? '模型缺少必要文件'}>
        新建图片
      </Unavailable>
    )
  return <DraftPicture store={store} draft={dragged} look="pill primary" />
}

/** Draft the model, not a change of location. The canvas still asks where to run it if no choice was saved. */
function DraftPicture({ store, draft, look }: { store: Store; draft: DraggedModel; look: string }) {
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  return mayEdit ? (
    <button className={look} onClick={() => store.set({ place: CANVAS, draftModel: draft })}>
      新建图片
    </button>
  ) : (
    <Unavailable look={look} reason="viewer" why="向所有者申请编辑">
      新建图片
    </Unavailable>
  )
}

/**
 * A platform's model: how it stands, with the way on where none of its platforms can run it; each platform it runs on
 * with what a run costs there at each tier, about how long it takes, and the way to that platform's keys and spending;
 * what it can do; and a picture to draft with it.
 */
function CloudDetails({ store, model }: { store: Store; model: LibraryModel }) {
  const { backends, models } = useStore(store, (s) => s.backend)
  const families = familyNames(useStore(store, (s) => s.contributions).entries)
  // A platform's model stands by its platforms' keys alone: no Python environment of this machine comes into it.
  const standing = modelStanding(model, { backends }, [])
  return (
    <div className="models-about">
      <span className="models-about-head">
        <h3>{model.name}</h3>
        <Standing model={model} standing={standing} />
        <PlatformFix model={model} standing={standing} info={{ backends }} onEngines={(plugin) => jump(store, placeAt('engine', plugin))} />
      </span>
      {model.platforms?.map(({ backend, prices = [], seconds }) => {
        const platform = backends.find((b) => b.id === backend)
        const inputs = models.find((m) => m.id === model.id && m.backend === backend)?.imageInputs
        return (
          <span key={backend} className="library-facts">
            <Stat label="运行于">
              <Chip tone="info">{platform?.name ?? backend}</Chip>
            </Stat>
            {prices.length ? (
              prices.map((p) => (
                <Stat key={`${p.tier} ${p.per}`} label={prices.length > 1 ? `价格（${tierName(p.tier)}）` : '价格'} mono>
                  {pricePer(p)}
                </Stat>
              ))
            ) : (
              <Stat label="价格">价格未知</Stat>
            )}
            {seconds !== undefined && (
              <Stat label="用时" mono>
                {`约 ${Math.max(1, Math.round(seconds))} 秒`}
              </Stat>
            )}
            {inputs?.maxImages !== undefined && (
              <Stat label="输入图片上限" mono>
                {inputs.maxImages} 张
              </Stat>
            )}
            {inputs?.maxReferences !== undefined && (
              <Stat label="参考图上限" mono>
                {inputs.maxReferences} 张
              </Stat>
            )}
            {platform && (
              <button className="link" onClick={() => jump(store, placeAt('engine', platform.plugin))}>
                查看「{platform.name}」的密钥和花费
              </button>
            )}
          </span>
        )
      })}
      <Chips model={model} names={{ families }} />
      <NewPicture store={store} model={model} standing={standing} />
    </div>
  )
}

/** Each source keeps its own time and peak. A published peak is not a measurement of a run on this computer. */
function Measured({ result }: { result: EnginePerformance }) {
  if (result.seconds === undefined) return null
  const test = result.published ?? result.benchmark
  return (
    <span className="model-measurements">
      {result.source === 'local' && (
        <span className="model-chips">
          <Chip tone="accent">本机实测 {result.samples} 次</Chip>
          <Chip>中位数 {sampleTime(result.seconds)}</Chip>
          <Chip>观测显存峰值 {result.peakBytes ? gb(result.peakBytes) : '未记录'}</Chip>
        </span>
      )}
      {test && (
        <span className="model-chips">
          <Source test={test} />
          <Chip>{test.seconds} 秒 / 次</Chip>
          <Chip>测试显存峰值 {test.peakBytes ? gb(test.peakBytes) : '未注明'}</Chip>
          {test.note && <small>{test.note}</small>}
        </span>
      )}
      {result.fastest && <Chip tone="accent">同条件最快</Chip>}
      {result.economical && <Chip tone="accent">更省显存</Chip>}
    </span>
  )
}

const forPicture = (m: BackendModel): DraggedModel => ({
  model: m.id,
  ref: { kind: 'model', name: m.name, ...(m.sha256 && { sha256: m.sha256 }), ...(m.family && { family: m.family }) },
})

/** Only an installed text-to-image model can supply a real default task. A catalog of downloads alone cannot. */
function imagePlan(store: Store, option: EngineOption): PicturePlan | undefined {
  const { model, state } = option
  if (state !== 'ready' || !model?.capabilities.includes('text-to-image')) return
  const recipe = act.modelRecipe(store, forPicture(model))
  if (recipe.model !== model.id || recipe.output !== 'image') return
  const plan = { recipe, sockets: [] }
  return incompatible(store.state.backend, model, plan) ? undefined : plan
}

interface OptionList {
  store: Store
  options: EngineOption[]
  row: ReturnType<typeof useOfferRow>
}

function LocalOptions({ store, options, current, row }: OptionList & { current: EngineOption }) {
  const info = useStore(store, (s) => s.backend)
  const devices = useStore(store, (s) => s.gpu.devices)
  // modelRecipe reads the current settings, including changes from another window.
  useStore(store, (s) => s.settings)
  let plan = imagePlan(store, current)
  if (!plan) {
    for (const option of options) {
      if (option !== current) plan = imagePlan(store, option)
      if (plan) break
    }
  }
  const work = plan && workOf(plan)
  const choices = work ? revisionOptions(info, current.variant.revision, devices, work, (m) => incompatible(info, m, plan)) : options
  return (
    <div className="model-options" role="group" aria-label="本机运行方案">
      {work && choices.some((o) => o.seconds !== undefined) && (
        <span className="library-facts">
          <Stat label="新建图片默认设置">{devices[0]?.name}</Stat>
          <TaskFacts work={work} />
        </span>
      )}
      <Alternatives store={store} options={choices} row={row} plan={plan} />
    </div>
  )
}

function OptionFacts({ option, short }: { option: EngineOption; short: boolean }) {
  const { backend, variant, model, item, state, remainingBytes, problem } = option
  return (
    <>
      <span className="model-chips">
        <strong>{backend.name}</strong>
        <Variant variant={variant} />
        {state === 'ready' && !option.recommended && <Status tone="ok">可运行</Status>}
        {state === 'blocked' && <Status tone="warn">未就绪</Status>}
        {option.recommended && !short && <Chip tone="accent">推荐</Chip>}
        {option.recommended && !short && <small>{option.reason}</small>}
      </span>
      <span className="library-facts">
        <Stat label="额外下载" mono>
          {remainingBytes === undefined ? '大小未知' : remainingBytes === 0 ? '无需下载' : bytes(remainingBytes)}
        </Stat>
        {option.seconds === undefined && (
          <>
            <Stat label="用时">暂无实测</Stat>
            <Stat label="显存峰值">{model?.processorOnly ? '仅 CPU' : '暂无数据'}</Stat>
          </>
        )}
      </span>
      <Measured result={option} />
      {item && item.name !== variant.name && item.name !== `${variant.name} · ${variant.precision}` && <small>{item.name}</small>}
      {variant.note && <small>{variant.note}</small>}
      {problem && <small className="bad">{problem}</small>}
    </>
  )
}

/** One draft action per exact model. If several places offer it, prefer its saved row, without changing that choice. */
function draftRows(info: BackendInfo, options: EngineOption[]) {
  const rows = new Map<string, { option: EngineOption; shared: boolean }>()
  for (const option of options) {
    const m = option.model
    if (option.state !== 'ready' || !m?.capabilities.includes('text-to-image')) continue
    if (!rows.has(m.id) || info.runsOn[m.id] === m.backend) rows.set(m.id, { option, shared: false })
  }
  if (rows.size) {
    for (const m of info.models) {
      const row = rows.get(m.id)
      if (row && row.option.backend.id !== m.backend) row.shared = true
    }
  }
  return rows
}

/** The same comparison rows serve a file's other weights and an engine's full list, including the current weights. */
function Alternatives({ store, options, row, plan }: OptionList & { plan: PicturePlan | undefined }) {
  const info = useStore(store, (s) => s.backend)
  const drafts = useMemo(() => draftRows(info, options), [info, options])
  return (
    <ul className="library model-alternatives" aria-label="更多运行方案">
      {options.map((option) => {
        const { backend, item, model, state } = option
        const key = itemOffered(backend.id, item?.id ?? model!.id)
        if (item && downloadable(option)) {
          const props = row(backend, item, option)
          return <LibraryRow key={key} {...props} alternative={<OptionFacts option={option} short={!!props.short} />} />
        }
        const target = model && drafts.get(model.id)
        const draft = model && target?.option === option && (plan ?? imagePlan(store, option)) ? forPicture(model) : undefined
        const saved = draft && target?.shared && model && info.runsOn[model.id]
        return (
          <li key={key} className="library-item">
            <div className="library-text">
              <OptionFacts option={option} short={false} />
              {draft && target?.shared && (
                <small>
                  {saved ? `沿用已选位置「${info.backends.find((b) => b.id === saved)?.name ?? saved}」` : '在画布上选择运行位置'}
                </small>
              )}
            </div>
            {draft && <DraftPicture store={store} draft={draft} look="link" />}
            {state === 'blocked' && (
              <button className="link" onClick={() => jump(store, placeAt('engine', backend.plugin))}>
                查看引擎
              </button>
            )}
          </li>
        )
      })}
    </ul>
  )
}

/**
 * A model file of this machine: how it stands, its size and the engines that run it, where its bytes are, what its site
 * says of it, and a picture to draft with it; what the person wrote down of it, behind 编辑.
 */
function LocalDetails({ store, model }: { store: Store; model: LibraryModel }) {
  const [editing, setEditing] = useState(false)
  const [open, select] = useContext(Comparing)!
  const key = `file:${model.id}`
  const more = open === key
  const updates = useStore(store, (s) => s.models.updates)
  const info = useStore(store, (s) => s.backend)
  const devices = useStore(store, (s) => s.gpu.devices)
  const envs = useStore(store, (s) => s.envs)
  const families = familyNames(useStore(store, (s) => s.contributions).entries)
  const names = { backends: new Map(info.backends.map((b) => [b.id, b.name])), info }
  const standing = modelStanding(model, info, envs)
  const choices = info.models.filter((m) => m.id === model.id)
  const blocked = new Map<string, string>()
  for (const m of choices) {
    const why =
      info.backends.find((b) => b.id === m.backend)?.library?.unsupported ??
      placeBlocker(info, envs, model.id, m.backend)?.why ??
      incompatible(info, m, undefined)
    if (why) blocked.set(m.backend, why)
  }
  const ready = standing.state === 'ready' || standing.state === 'update'
  const here =
    (model.kind === 'model' || model.kind === 'video') &&
    (model.state === 'ready' || model.state === 'update' || model.state === 'partial') &&
    model.machines.some((p) => p.machine === null && p.present)
  const available = standing.runs.filter((b) => b.ready && !blocked.has(b.id))
  // Use precisely what 新建图片 would draft. Editors and tasks needing an input have no such benchmark here.
  const local = here && ready && info.backends.some((b) => b.local && available.some((run) => run.id === b.id))
  const draft = local ? draggedOf(model, info) : null
  const plan = draft?.model ? { recipe: act.modelRecipe(store, draft), sockets: [] } : undefined
  const eligible = new Set<string>()
  if (local) {
    for (const m of choices) {
      if (available.some((b) => b.id === m.backend) && (!plan || !incompatible(info, m, plan))) eligible.add(m.backend)
    }
  }
  const task = plan && plan.recipe.model === model.id && eligible.size ? plan : undefined
  const work = task && workOf(task)
  const results = local ? compareEngines(info, model.id, devices, work, (id) => !eligible.has(id)) : undefined
  const options = here ? moreOptions(info, model.id, devices, work, (m) => incompatible(info, m, task)) : []
  const row = useOfferRow(store, info.backends, more && options.some(downloadable))
  const timed = results && choices.some((m) => eligible.has(m.backend) && results.get(m.backend)?.seconds !== undefined)
  return (
    <div className="models-about">
      <span className="models-about-head">
        <h3>{model.name}</h3>
        <Standing model={model} standing={standing} />
      </span>
      <span className="library-facts">
        <Stat label="大小" mono>
          {bytes(model.size)}
        </Stat>
        <Stat label="运行于">
          <span className="model-chips">
            {ready && choices.length ? (
              available.length ? (
                available.map((b) => {
                  const result = results?.get(b.id)
                  return (
                    <Chip key={b.id} tone={result?.recommended ? 'accent' : 'ok'} tip={result?.reason}>
                      {b.name}
                      {result?.recommended && <span>推荐</span>}
                    </Chip>
                  )
                })
              ) : (
                '暂无可用引擎'
              )
            ) : filling(model, standing) ? (
              <Fill model={model} />
            ) : standing.at?.library?.unsupported ? (
              standing.at.library.unsupported
            ) : (standing.state === 'unsupported' || standing.state === 'partial') && standing.why ? (
              standing.why
            ) : (
              <RunsOn
                model={model}
                standing={standing}
                names={names}
                onEngines={(plugin, machine) => jump(store, machine === undefined ? placeAt('engine', plugin) : machineCard(machine))}
              />
            )}
          </span>
        </Stat>
        {work && !timed && !!eligible.size && <Stat label="新建图片默认设置">暂无实测</Stat>}
        {choices.map((m) => {
          const why = blocked.get(m.backend)
          const result = results?.get(m.backend)
          if (!why && !m.note && !result?.variant && result?.seconds === undefined) return null
          if (why && !ready) return null
          return (
            <Stat key={m.backend} label={names.backends.get(m.backend) ?? m.backend}>
              {why ?? (
                <span className="model-chips">
                  {m.note?.split(' · ').map((part) => (
                    <Chip key={part}>{part}</Chip>
                  ))}
                  {result?.variant && <Variant variant={result.variant} />}
                  {result?.variant?.note && result.variant.note !== m.note && <span>{result.variant.note}</span>}
                  {result && eligible.has(m.backend) && <Measured result={result} />}
                </span>
              )}
            </Stat>
          )
        })}
      </span>
      {work && (timed || (more && options.some((o) => o.seconds !== undefined))) && (
        <span className="library-facts">
          <Stat label="新建图片默认设置">{devices[0]?.name}</Stat>
          <TaskFacts work={work} />
        </span>
      )}
      {options.length > 0 && (
        <button className="link engine-action" aria-expanded={more} onClick={() => select(more ? undefined : key)}>
          {more ? '收起更多运行方案' : '更多运行方案'}
          <CountBadge count={options.length} />
        </button>
      )}
      {more && options.length > 0 && <Alternatives store={store} options={options} row={row} plan={task} />}
      <ul className="models-files" aria-label="文件">
        {model.locations.map((path) => (
          <li key={path}>
            <span className="path">{path}</span>
            <Reveal path={path} small icon={<FolderOpen />} />
          </li>
        ))}
      </ul>
      <Chips model={model} names={{ families }} />
      {choices.map((m) => m.licence && <ModelLicence key={m.backend} licence={m.licence} />)}
      {model.entry && <ModelSiteInfo model={model.entry} update={updates?.[model.id]} />}
      <span className="models-about-actions">
        <NewPicture store={store} model={model} standing={standing} />
        {model.entry && <EditCard editing={editing} onToggle={() => setEditing(!editing)} />}
      </span>
      {editing && model.entry && <CardFields id={model.id} card={model.entry.card} />}
    </div>
  )
}

/** 编辑, which opens a model's card to change it, for a page that may change the library. */
function EditCard({ editing, onToggle }: { editing: boolean; onToggle(): void }) {
  if (!useContext(Manages)) return <OwnerOnly look="pill">编辑</OwnerOnly>
  return (
    <button className="pill" aria-expanded={editing} onClick={onToggle}>
      编辑
    </button>
  )
}

/** A model's card, each field saved when left; an emptied field goes back to what the library knows. */
function CardFields({ id, card }: { id: string; card: ModelCard }) {
  const save = (patch: Partial<ModelCard>) => void act.models.setCard(id, patch)
  const field = (label: string, value: string, put: (value: string) => void, placeholder?: string) => (
    <label className="card-field">
      <span>{label}</span>
      <input
        defaultValue={value}
        placeholder={placeholder}
        onKeyDown={(e) => isEnter(e) && e.currentTarget.blur()}
        onBlur={(e) => e.currentTarget.value.trim() !== value && put(e.currentTarget.value.trim())}
      />
    </label>
  )
  return (
    <div className="model-card-fields">
      {field('名称', card.name, (name) => save({ name }))}
      {field(
        '触发词',
        (card.triggerWords ?? []).join(', '),
        (words) =>
          save({
            triggerWords: words
              .split(/[,，]/)
              .map((w) => w.trim())
              .filter(Boolean),
          }),
        '以逗号分隔',
      )}
      {field('许可', card.licence ?? '', (licence) => save({ licence }))}
      {field('封面地址', card.cover ?? '', (cover) => save({ cover }), 'https://')}
      {field('备注', card.notes ?? '', (notes) => save({ notes }))}
      {card.settings && (
        <Row label="推荐设置">
          <span className="library-facts">
            {Object.entries(card.settings).map(([k, v]) => (
              <Stat key={k} label={SETTING_NAMES[k] ?? k} mono>
                {v}
              </Stat>
            ))}
          </span>
        </Row>
      )}
    </div>
  )
}
