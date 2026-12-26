/**
 * The 引擎与平台 place: the machine's GPU, a card for each backend that runs on this machine (on a server's page, the
 * server), with the runtimes it uses, and the runtimes none of them uses, a card for each remote machine while the
 * preference `remoteMachines` is on, and for each cloud platform, what the project spent and may spend, and the whole
 * log, which has no other home. Ready cards come first; each card that is not ready says what to do next. Adding a
 * machine takes the place's page over until it is done.
 */
import { use, useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent, type ReactNode } from 'react'
import type { ProjectDocument } from '@picreation/core'
import type {
  BackendSummary,
  ComponentInfo,
  Contribution,
  EnvInfo,
  GpuState,
  PluginInfo,
  UpdatePolicy,
} from '@picreation/kernel/shared/api'
import { SERVER_MACHINE } from '@picreation/kernel/shared/calls/machines'
import { itemOffered } from '@picreation/kernel/shared/calls/worker'
import type { StarterPlan } from '@picreation/kernel/shared/firstRun'
import { gb } from '@picreation/kernel/shared/gpu'
import { money, readImage, sumCosts } from '@picreation/kernel/shared/image'
import { engineBuilds, engineState, platformState, type EngineState, type PlatformState } from '@picreation/kernel/shared/standing'
import type { Cost, LibraryItem, LibraryState } from '@picreation/plugin-api'
import * as act from '../../actions'
import { api } from '../../bridge'
import { Choice } from '../../canvas/controls'
import { Again, Clock, Close, Engine as EngineIcon, Eye, IconButton, Key, Layers, Log, Play, Settings, Trash } from '../../icons'
import { isEnter } from '../../keys'
import { dateTime, OWN_MACHINE, pasteText } from '../../labels'
import { jump, placeAt, type Where } from '../../places/places'
import { PlaceScrollContext } from '../../places/stepIn'
import { Reveal } from '../Reveal'
import { holds, useProjectSpent, useStore, type Store } from '../../store'
import { toast } from '../../toast'
import { BLOCKED, blockedTip, Card, Chip, CountBadge, Empty, Stat, Status, Unavailable, type Tone } from '../../ui/labels'
import { SecretInput } from '../../ui/inputs'
import { Meter, SegmentedProgress } from '../../ui/meters'
import { AddMachine } from './AddMachine'
import { EngineRuntimes, OtherRuntimes, useOwnEngines, useOwnStart, uses } from './Components'
import { ENV_TONE } from './EnvRows'
import { GpuPanel } from './GpuPanel'
import { LogPanel } from '../LogPanel'
import { LibraryRow, retryFor } from './libraryRow'
import { ADD_MACHINE, REMOTE_MACHINES, RemoteMachines } from './Machines'
import { PerformanceDetails, performanceSummary } from './Performance'
import { CredentialRow, PluginSettingRow } from './pluginFields'
import { bytes, Foot, Group, Row, typedAmount, usePreferences } from './primitives'
import { SettingsText, sectionsNamedIn, useSections } from './sections'
import type { SettingId } from './settingsIndex'

// The model library, the ways to start and their tests import these from this page.
export { engineState, platformState, type EngineState, type PlatformState }

type Look = { tone: Tone; label: string; tip?: string }

export const ENGINE_LOOK: Record<EngineState, Look> = {
  ready: { tone: 'ok', label: '可用' },
  installing: { tone: 'info', label: '安装中' },
  absent: { tone: 'neutral', label: BLOCKED.uninstalled },
  empty: { tone: 'neutral', label: BLOCKED.uninstalled, tip: blockedTip('uninstalled', '还没有模型') },
  unset: { tone: 'neutral', label: BLOCKED.disconnected },
  failed: { tone: 'danger', label: BLOCKED.stopped },
  starting: { tone: 'neutral', label: '启动中' },
}

export const PLATFORM_LOOK: Record<PlatformState, Look> = {
  valid: { tone: 'ok', label: '密钥有效' },
  invalid: { tone: 'danger', label: BLOCKED.invalidKey },
  none: { tone: 'neutral', label: BLOCKED.key },
  unchecked: { tone: 'info', label: '未验证' },
  offline: { tone: 'warn', label: BLOCKED.disconnected },
}

/** The cards in the order the place shows them: by `rank`, lowest first, and as the plugins declare them at a rank. */
const ranked = (list: BackendSummary[], rank: (b: BackendSummary) => number) =>
  list
    .map((b, i) => ({ b, i }))
    .sort((x, y) => rank(x.b) - rank(y.b) || x.i - y.i)
    .map(({ b }) => b)

/** A platform the person gave a key comes before one without: first those the platform took, then those it did not tell of. */
const PLATFORM_RANK: Record<PlatformState, number> = { valid: 0, unchecked: 1, offline: 1, invalid: 2, none: 3 }

/**
 * Platforms in the order they first showed, those with a key saved first, so that a key saved, checked or cleared
 * while the page is open moves no card or row under the pointer; the page orders them again when it opens next.
 */
export function useSteadyOrder(all: BackendSummary[]): BackendSummary[] {
  const [seen, setSeen] = useState<readonly string[]>([])
  const fresh = all.filter((b) => !seen.includes(b.id))
  const order = [...seen, ...fresh.filter((b) => !b.missing).map((b) => b.id), ...fresh.filter((b) => b.missing).map((b) => b.id)]
  // Set while rendering, as React keeps what it derives from earlier props: it renders again at once, before painting.
  if (fresh.length > 0) setSeen(order)
  return order.flatMap((id) => all.find((b) => b.id === id) ?? [])
}

/**
 * What the project's pictures made by `backend` cost in the calendar month of `now`. Only the open project's: what
 * other projects spent is not where the page can read it.
 */
export function monthSpent(doc: ProjectDocument, backend: string, now: Date): Cost[] {
  const start = new Date(now.getFullYear(), now.getMonth(), 1).getTime()
  return sumCosts(
    Object.values(doc.nodes).flatMap((node) =>
      (readImage(node)?.results ?? []).flatMap(({ made }) =>
        made?.cost && made.provenance?.backend.id === backend && (made.at ?? 0) >= start ? [made.cost] : [],
      ),
    ),
  )
}

/** The whole log at the foot of the place, where the place's count of new errors, a page's error and a search lead. */
export const ENGINE_LOGS: Where = { ...placeAt('engine'), setting: 'logs' satisfies SettingId }

/**
 * 引擎与平台. A page without `admin` is a person on someone else's machine: it shows the cloud platforms, with that
 * person's own keys, checks, balances and spend; the machine's engines, remote machines and runtimes are the owner's,
 * of which a member of a server sees, read-only, the server's engines their models run on and the server itself.
 */
export function Engines({ store }: { store: Store }) {
  const mayAdmin = useStore(store, (s) => holds(s, 'admin'))
  const backend = useStore(store, (s) => s.backend)
  const plugins = useStore(store, (s) => s.plugins.plugins)
  const envs = useStore(store, (s) => s.envs)
  const gpu = useStore(store, (s) => s.gpu)
  // Opened for one plugin, such as a model whose platform needs its key: the place brings its card into view by its
  // plugin (places/Stage.tsx), and the card stays lit as what the way here led to.
  const wanted = useStore(store, (s) => s.place.plugin)
  // Opened at the log, as a search or an error leads there, it is lit; an error opens it at the lines of what it came from.
  const atLog = useStore(store, (s) => s.place.setting === ENGINE_LOGS.setting)
  const logged = useStore(store, (s) => (s.place.setting === ENGINE_LOGS.setting ? s.place.log : undefined))
  // A kernel on a server shows its one machine, the server, whatever the preference.
  const remote = useStore(store, (s) => s.preferences.remoteMachines || s.serverState !== undefined)
  // A link that opened 添加机器 returns here even when the owner keeps remote machines hidden by default.
  const atRemoteMachines = useStore(store, (s) => s.place.setting === REMOTE_MACHINES)
  const [adding, setAdding] = useState(false)
  // Opened at 添加机器, as 服务器's 开一台服务器 leads, the place shows that page at once, where its tile would be: to the
  // owner, and not on a server, whose one machine is the server itself. Leaving it shows the remote machines, the new
  // one's card among them, and keeps the link's 返回.
  const addAsked = useStore(store, (s) => s.place.setting === ADD_MACHINE && holds(s, 'admin') && s.serverState === undefined)
  const doneAdding = () => {
    setAdding(false)
    if (addAsked) store.set({ place: { ...store.state.place, setting: REMOTE_MACHINES } })
  }
  // Adding a machine shows in place of the cards from this page's own state, which the place does not know of: this page
  // puts the place at the form's top as it opens, and once it is left, done or not, at 远程机器, where adding one began
  // and where a machine just added shows, rather than where the place was.
  const place = use(PlaceScrollContext)
  const machines = useRef<HTMLDivElement>(null)
  const wasAdding = useRef(false)
  useLayoutEffect(() => {
    if (adding) place.to(0)
    else if (wasAdding.current) machines.current?.scrollIntoView({ block: 'start' })
    wasAdding.current = adding
  }, [adding, place])
  // A machine's backends show on its own card, not as this machine's engines. Of those not ready, the one the empty
  // canvas offers to start with leads, and keeps its place while it installs: the recommended start's (`localStart`), as
  // sd.cpp's without an NVIDIA GPU. A start without a model gives way to a starter plan that fits, as there: the plan's
  // engine leads then. Which plans fit is the kernel's to say (`firstRun`), so nothing leads until it has.
  const state = (b: BackendSummary) =>
    engineState(
      b,
      envs.filter((e) => e.plugin === b.plugin),
    )
  const own = useOwnEngines(store)
  const recommended = useOwnStart(store)
  const contributions = useStore(store, (s) => s.contributions.entries)
  const declared = (b: BackendSummary) =>
    contributions.some((c) => c.kind === 'starterPlans' && c.enabled && runsOn(c.plugin, c.data.backend, b))
  const fitting = useFittingPlans(store, mayAdmin && !recommended?.model && own.some(declared))
  const planned = recommended?.model ? undefined : own.find((b) => fitting?.some((p) => runsOn(p.engine.plugin, p.engine.backend, b)))
  const weighing = !recommended?.model && fitting === null
  const start = weighing ? undefined : (planned ?? recommended?.backend)?.id
  const local = ranked(own, (b) => (b.ready ? 0 : b.id === start ? 1 : 2))
  const here = OWN_MACHINE[useStore(store, (s) => (s.server ? 'server' : 'here'))]
  // One 安装 is the place's next step: the leading engine's, or without one the first engine that runs here; the
  // others' are plain. While an engine installs, that install is the step, and no other 安装 takes its place. Opened
  // for one engine, as a workflow that only it runs sends here, that engine's 安装 is the step, not the start's.
  const installable = (b: BackendSummary) => state(b) === 'absent' && !b.library?.unsupported
  const asked = local.find((b) => b.plugin === wanted && installable(b))
  const lead = local.some((b) => state(b) === 'installing')
    ? undefined
    : (asked ?? (weighing ? undefined : local.find((b) => installable(b) && (start === undefined || b.id === start))))
  const cloud = useSteadyOrder(
    ranked(
      backend.backends.filter((b) => b.cloud),
      (b) => PLATFORM_RANK[platformState(b)],
    ),
  )
  const pluginOf = (b: BackendSummary) => plugins.find((p) => p.id === b.plugin)
  // A plugin turned off, or with a backend that is not in the cloud, is the machine's, whose keys need `admin`, as the
  // kernel holds (`routes/plugins.ts`).
  const personal = (b: BackendSummary) =>
    pluginOf(b)?.enabled === true && backend.backends.every((other) => other.plugin !== b.plugin || other.cloud)
  const finding = backend.starting && backend.backends.length === 0
  if (addAsked || ((remote || atRemoteMachines) && adding)) return <AddMachine store={store} onDone={doneAdding} />
  return (
    <>
      {mayAdmin && (
        <>
          <GpuHead gpu={gpu} />
          <section className="engines-part" aria-label={`${here.name}引擎`}>
            <h3>{here.name}引擎</h3>
            {finding && <p className="quiet">正在查找引擎…</p>}
            {!finding && local.length === 0 && (
              <Missing store={store} title={`还没有${here.name}引擎`} text={`${here.name}引擎由插件提供，用${here.gpu}生成。`} />
            )}
            <div className="engine-grid">
              {local.map((b) => (
                <div key={b.id} data-plugin={b.plugin} data-found={b.plugin === wanted || undefined}>
                  <EngineCard
                    store={store}
                    b={b}
                    plugin={pluginOf(b)}
                    envs={envs.filter((e) => e.plugin === b.plugin)}
                    wanted={b.plugin === wanted}
                    lead={b === lead}
                    recommended={b.id === start}
                  />
                </div>
              ))}
            </div>
            <GpuPanel gpu={gpu} machine={here.name} />
            <OtherRuntimes store={store} />
          </section>
          {(remote || atRemoteMachines) && (
            <div ref={machines} className="engines-machines">
              <RemoteMachines store={store} onAdd={() => setAdding(true)} />
            </div>
          )}
        </>
      )}
      {!mayAdmin && <ServerEngines store={store} />}
      <section className="engines-part" aria-label="云端平台">
        <h3>云端平台</h3>
        {finding && <p className="quiet">正在查找云端平台…</p>}
        {!finding && cloud.length === 0 && (
          <Missing store={store} title="还没有云端平台" text="云端平台由插件提供，填写 API 密钥后即可生成。" />
        )}
        <div className="engine-grid">
          {cloud.map((b) => (
            <div key={b.id} data-plugin={b.plugin} data-found={b.plugin === wanted || undefined}>
              <PlatformCard store={store} b={b} plugin={pluginOf(b)} keyed={mayAdmin || personal(b)} />
            </div>
          ))}
        </div>
        <Spend store={store} />
      </section>
      {/* The kernel's lines and the page's errors belong to no engine's card, so the log in full has a part of its own. */}
      {mayAdmin && (
        <section className="engines-part" aria-label="日志">
          <div className="engine-log" data-setting={ENGINE_LOGS.setting} data-found={atLog || undefined}>
            {/* Drawn afresh for another source, which its filter starts at. */}
            <LogPanel key={logged ?? ''} store={store} source={logged} />
          </div>
        </section>
      )}
    </>
  )
}

/** Engines a member of a server has no use for: they run nothing until its owner installs or connects them. */
const IDLE_FOR_MEMBERS: ReadonlySet<EngineState> = new Set(['absent', 'unset'])

/**
 * For a member of a server: the server's engines that run or will, each with where it stands as its owner reads it
 * (`ServerView.engines`), in the owner's order, and the server with its GPUs and queue, read-only, as its owner installs
 * and runs them; none elsewhere.
 */
function ServerEngines({ store }: { store: Store }) {
  const server = useStore(store, (s) => s.serverState !== undefined)
  const states = useStore(store, (s) => s.serverState?.view?.engines)
  // The server's runtimes are its owner's, which this page is not told of: the worker says where each engine stands.
  const stateOf = (b: BackendSummary) => states?.find((e) => `${e.id}@${SERVER_MACHINE}` === b.id)?.state ?? engineState(b)
  const engines = ranked(
    useStore(store, (s) => s.backend.backends).filter((b) => !b.cloud && b.machine === SERVER_MACHINE && !IDLE_FOR_MEMBERS.has(stateOf(b))),
    (b) => (b.ready ? 0 : 2),
  )
  if (!server) return null
  return (
    <>
      {engines.length > 0 && (
        <section className="engines-part" aria-label={`${OWN_MACHINE.server.name}引擎`}>
          <h3>{OWN_MACHINE.server.name}引擎</h3>
          <div className="engine-grid">
            {engines.map((b) => {
              const look = ENGINE_LOOK[stateOf(b)]
              return (
                <Card key={b.id} className="engine-card">
                  <header className="engine-card-head">
                    <h4>{b.ownName ?? b.name}</h4>
                    <Status tone={look.tone} tip={look.tip}>
                      {look.label}
                    </Status>
                  </header>
                  {b.modelCount !== undefined && (
                    <span className="engine-stats">
                      <Stat label="模型" mono>
                        {b.modelCount}
                      </Stat>
                    </span>
                  )}
                </Card>
              )
            })}
          </div>
        </section>
      )}
      <RemoteMachines store={store} onAdd={() => undefined} />
    </>
  )
}

/** Whether `b` is plugin `plugin`'s backend `backend`; one on a machine is listed as `<id>@<machine>`. */
const runsOn = (plugin: string, backend: string, b: BackendSummary) =>
  plugin === b.plugin && b.id === (b.machine === undefined ? backend : `${backend}@${b.machine}`)

/**
 * The starter plans that fit the machine, as the kernel weighs them for the ways to start, asked only while `wanted`:
 * null until the kernel answers, undefined while not wanted. Asked again when what the kernel weighs changes, the plans
 * turned on or the GPUs, and null again until it answers, so no plan that fitted before leads meanwhile. A failed ask
 * is told, and leaves none to lead.
 */
function useFittingPlans(store: Store, wanted: boolean): readonly StarterPlan[] | null | undefined {
  // The GPUs by their memory, not the memory in use, which changes all the time and weighs in no plan.
  const key = useStore(store, (s) =>
    wanted
      ? [
          ...s.contributions.entries.filter((c) => c.kind === 'starterPlans' && c.enabled).map((c) => `${c.plugin}@${c.version}/${c.id}`),
          ...s.gpu.devices.map((d) => `${d.name}:${d.totalBytes}`),
        ].join('\n')
      : '',
  )
  const [answer, setAnswer] = useState<{ key: string; plans: readonly StarterPlan[] } | null>(null)
  useEffect(() => {
    if (!wanted) return
    let live = true
    api.firstRun().then(
      (info) => live && setAnswer({ key, plans: info.plans }),
      (error: unknown) => {
        if (live) setAnswer({ key, plans: [] })
        act.failed(error)
      },
    )
    return () => {
      live = false
    }
  }, [wanted, key])
  return !wanted ? undefined : answer?.key === key ? answer.plans : null
}

/** A part with no card: what it would hold, and the way to the plugins that bring one, which only `admin` installs. */
function Missing({ store, title, text }: { store: Store; title: string; text: string }) {
  const mayAdmin = useStore(store, (s) => holds(s, 'admin'))
  return (
    <Empty title={title} text={text}>
      {mayAdmin ? (
        <button className="pill primary" onClick={() => jump(store, placeAt('plugins'))}>
          安装插件
        </button>
      ) : (
        <Unavailable look="pill primary" reason="admin">
          安装插件
        </Unavailable>
      )}
    </Empty>
  )
}

/** The first GPU and how much of its memory is in use; the 显卡 group below the engines says who holds it. */
function GpuHead({ gpu }: { gpu: GpuState }) {
  const device = gpu.devices[0]
  if (!device)
    return (
      <div className="engines-head">
        <Chip icon={<EngineIcon />}>未检测到显卡</Chip>
      </div>
    )
  const used = device.usedBytes
  return (
    <div className="engines-head">
      <Chip icon={<EngineIcon />}>{device.name}</Chip>
      {used !== undefined && (
        <span className="engines-vram">
          <Meter
            max={device.totalBytes}
            label="显存"
            valueText={`${gb(used)} / ${gb(device.totalBytes)}`}
            segments={[{ value: used, tone: gpu.pressure === 'high' ? 'warn' : 'accent' }]}
          />
        </span>
      )}
    </div>
  )
}

const UPDATE_CHOICES: { value: UpdatePolicy; label: string }[] = [
  { value: 'notify', label: '提醒我' },
  { value: 'auto', label: '自动' },
  { value: 'pinned', label: '固定版本' },
]

/** What a runtime not installed needs, in its chip's tip: 「未安装：需下载 51 MB」, when its size is known. */
const toDownload = (size: number | undefined) => blockedTip('uninstalled', size ? `需下载 ${bytes(size)}` : undefined)

/** How a Python environment on an engine's card stands, in its chip's tip, as its tone alone does not say it. */
function envTip(e: EnvInfo): string {
  switch (e.state) {
    case 'ready':
      return '已就绪'
    case 'absent':
      return toDownload(e.bytes)
    case 'installing':
      return '安装中'
    case 'outdated':
      return '可更新'
    case 'failed':
      return e.problem ? `安装失败：${e.problem}` : '安装失败'
  }
}

/** How a shared runtime on an engine's card stands, in its chip's tip: ready with what it takes on disk, or what it needs. */
function componentTip(c: ComponentInfo): string {
  switch (c.state) {
    case 'bundled':
      return '已就绪：内置'
    case 'system':
      return '已就绪：系统已安装'
    case 'installed':
      return c.disk ? `已就绪：占用 ${bytes(c.disk)}` : '已就绪'
    case 'update':
      return `可更新至 ${c.latest}`
    case 'missing':
      return toDownload(c.size)
    case 'downloading':
      return '下载中'
    case 'failed':
      return c.problem ? `安装失败：${c.problem}` : '安装失败'
    case 'unavailable':
      return blockedTip('unsupported', c.problem)
  }
}

/**
 * What 安装 fetches for engine `b`: the build offered for this machine, which asks for its environments as it installs,
 * or else the environments of `envs` its plugin lacks; with the bytes of those whose size is told, as a part whose
 * plugin does not tell its size, such as ComfyUI's source beside its environment, is left out of the sum. Null with
 * nothing to fetch, or where no build of its engine runs on this machine.
 */
export function engineInstall(b: BackendSummary, envs: readonly EnvInfo[]): { install(): void; bytes: number } | null {
  const builds = engineBuilds(b)
  const offered = builds.find((i) => i.recommended && i.state === 'available') ?? builds.find((i) => i.state === 'available')
  const absent = envs.filter((e) => e.state === 'absent')
  if (b.library?.unsupported || (!offered && absent.length === 0)) return null
  return {
    install: () => {
      if (offered) void act.library.download(offered.id, b.id)
      else for (const e of absent) void act.envs.install(e)
    },
    bytes: [...(offered ? [offered.size] : []), ...absent.map((e) => e.bytes)].reduce<number>((sum, n) => sum + (n ?? 0), 0),
  }
}

type EnginePart = 'logs' | 'runtimes' | 'more' | 'performance'

/** One of an engine card's actions: its icon with its name beside it, as an icon alone leaves it to be guessed. */
function CardAction({ label, expanded, onClick, children }: { label: string; expanded?: boolean; onClick(): void; children: ReactNode }) {
  return (
    <button className={`link engine-action${expanded ? ' on' : ''}`} aria-expanded={expanded} onClick={onClick}>
      {children}
      <span>{label}</span>
    </button>
  )
}

/**
 * A backend that runs on this machine: what it is for, as its plugin says, where it stands, what it runs on, and what
 * to do with it. Opened for its plugin (`wanted`), as from 插件 to fill in where its engine runs, its settings show
 * unfolded, or its runtimes when it is opened for one of them (`runtimeAt`). Its 安装 is the bright one only for the
 * `lead` engine to install; the engine the machine's start runs on is marked 推荐 (`recommended`). An engine the person
 * may run themselves, as its plugin takes its address, offers 连接 while it is not reached, beside 安装 where the app can
 * install it too; once they gave its address, 连接 is the bright one, as reaching the engine they run is the next step,
 * not installing another.
 */
function EngineCard({
  store,
  b,
  plugin,
  envs,
  wanted,
  lead,
  recommended,
}: {
  store: Store
  b: BackendSummary
  plugin?: PluginInfo
  envs: EnvInfo[]
  wanted: boolean
  lead: boolean
  recommended: boolean
}) {
  const entries = useStore(store, (s) => s.contributions.entries)
  const declared = entries.find((c): c is Contribution<'backends'> => c.kind === 'backends' && c.enabled && runsOn(c.plugin, c.id, b))?.data
  const description = declared?.description ?? plugin?.description
  const keys = declared?.credentialKeys
  const credentials = keys ? plugin?.credentials.filter((c) => keys.includes(c.key)) : plugin?.credentials
  const configurable = (plugin?.settings.length ?? 0) + (credentials?.length ?? 0) > 0
  const runtimes = useStore(store, (s) => s.components).filter((c) => uses(entries, b, c))
  const forRuntime = useStore(store, (s) => wanted && runtimes.some((c) => c.id === s.place.setting))
  const [open, setOpen] = useState<EnginePart | null>(forRuntime ? 'runtimes' : wanted && configurable ? 'more' : null)
  const toggle = (part: EnginePart) => setOpen(open === part ? null : part)
  const devices = useStore(store, (s) => s.gpu.devices)
  const records = b.machine === undefined && !!(b.variants?.length || b.history?.length)
  // Why an engine of the person's own cannot be reached is news only once they set it up or ask it to connect.
  const [connecting, setConnecting] = useState(() => credentials?.some((c) => c.saved) ?? false)
  const state = engineState(b, envs)
  // A service may keep its own weights, so importing a file into the app's model grid would not give it a model.
  const model =
    state === 'empty'
      ? b.library?.items.find((i) => i.kind === 'model' && i.state !== 'installed' && i.state !== 'update' && !b.unoffered?.includes(i.id))
      : undefined
  const builds = engineBuilds(b)
  const installing = builds.find((i) => i.state === 'downloading')
  const look: Look = installing?.paused
    ? { tone: 'warn', label: '已暂停' }
    : model
      ? { tone: 'neutral', label: '缺少模型' }
      : ENGINE_LOOK[state]
  const failures = builds.filter(retryFor)
  // Some backends report a startup failure on the engine itself rather than on the installed build.
  const down = state === 'failed' && b.problem && !failures.length ? builds.find((i) => i.active && i.state === 'installed') : undefined
  const offered = builds.find((i) => i.recommended && i.state === 'available') ?? builds.find((i) => i.state === 'available')
  // The plugin found that no build of its engine runs on this machine, such as one without an NVIDIA GPU.
  const unsupported = b.library?.unsupported
  const fetch = state === 'absent' ? engineInstall(b, envs) : null
  // Its plugin takes the address of the engine where the person runs it, and they may have given it.
  const addressed = credentials?.some((c) => c.type === 'text') ?? false
  const reaches = credentials?.some((c) => c.type === 'text' && c.saved) ?? false
  const connects = (state === 'unset' && (keys === undefined || !!credentials?.length)) || (state === 'absent' && addressed)
  const components = runtimes.filter((c) => c.owner === b.plugin)
  const sections = useSections(store)
  // It installs builds it could not list, as when the releases did not come: the card says why and offers to list them
  // again. A problem of the backend's that only sends the person to this very place, as 未安装引擎 does, gives way to it;
  // any other, as an engine of the person's own that does not start, stays.
  const unlisted = state === 'absent' && b.library?.problem !== undefined && builds.length === 0
  const here = b.problem ? sectionsNamedIn(b.problem, sections) : []
  const sendsHere = unlisted && here.length > 0 && here.every((id) => id === 'engine')
  const told = state === 'failed' || state === 'starting' || (connects && connecting) || (unlisted && !sendsHere)
  const why = told ? (b.problem ?? b.busy) : undefined
  const install = lead && !reaches ? 'pill primary engine-install' : 'pill engine-install'
  return (
    <Card className={`engine-card ${state}`}>
      <header className="engine-card-head">
        {/* Under 服务器引擎 the machine goes without saying, which 运行于's lists of every machine's still name. */}
        <h4>{b.ownName ?? b.name}</h4>
        {recommended && <Chip tone="accent">推荐</Chip>}
        <Status tone={look.tone} tip={look.tip}>
          {look.label}
        </Status>
      </header>
      {description && <p className="engine-about">{description}</p>}
      {state === 'installing' ? (
        <Installing item={installing} envs={envs} />
      ) : state === 'absent' ? (
        // A build that does not fit is not one to name as what 安装 would fetch.
        !unsupported &&
        offered?.note && (
          <span className="engine-chips">
            <Chip tip={offered.tip}>{offered.note}</Chip>
          </span>
        )
      ) : (
        <span className="engine-stats">
          {b.engine && (
            <Stat label="版本" mono>
              <span data-tip={b.engine.version} aria-description={b.engine.version}>
                {b.engine.version}
              </span>
            </Stat>
          )}
          {/* Only a running engine runs anything, whatever it lists. */}
          {state === 'ready' && b.modelCount !== undefined && <Stat label="可运行">{b.modelCount} 个模型</Stat>}
          {(builds.length ? builds.some((i) => i.active) : envs.some((e) => e.state === 'ready')) ? (
            <Stat label="来源">PiCreation 安装</Stat>
          ) : (
            b.ready && <Stat label="来源">自行安装</Stat>
          )}
        </span>
      )}
      {why && !failures.some((i) => i.problem === why || i.detail === why) && (
        <p className={state === 'failed' ? 'engine-problem bad' : 'engine-problem'}>
          <SettingsText store={store} text={why} />
        </p>
      )}
      {open !== 'more' && failures.length > 0 && (
        <ul className="library engine-issues" aria-label="引擎版本异常">
          {failures.map((item) => (
            <LibraryRow key={item.id} item={item} backend={b.id} store={store} summary />
          ))}
        </ul>
      )}
      {(envs.length > 0 || components.length > 0) && (
        <span className="engine-chips">
          {envs.map((e) => (
            <Chip key={e.id} tone={ENV_TONE[e.state]} tip={envTip(e)}>
              {e.name}
            </Chip>
          ))}
          {components.map((c) => (
            <Chip key={c.id} tone={c.state === 'failed' || c.state === 'unavailable' ? 'danger' : 'neutral'} tip={componentTip(c)}>
              {c.version ? `${c.name} ${c.version}` : c.name}
            </Chip>
          ))}
        </span>
      )}
      {state === 'absent' && unsupported && (
        // Greyed where 安装 would be, so the card still says what it lacks; 版本与设置 still lists every build.
        <Unavailable look={install} reason="unsupported" why={unsupported}>
          安装
        </Unavailable>
      )}
      {fetch && (
        <button className={install} onClick={fetch.install}>
          <span>安装</span>
          {fetch.bytes > 0 && <span className="ui-mono">{bytes(fetch.bytes)}</span>}
        </button>
      )}
      {connects && (
        <button
          className={lead && reaches ? 'pill primary engine-install' : 'pill engine-install'}
          onClick={() => {
            setConnecting(true)
            if (configurable) setOpen('more')
          }}
        >
          <span>连接</span>
        </button>
      )}
      {state === 'empty' && (
        <button
          className="pill engine-install"
          onClick={() => jump(store, model ? { ...placeAt('sites'), setting: itemOffered(b.id, model.id) } : placeAt('models'))}
        >
          <span>{model ? '获取模型' : '打开模型库'}</span>
        </button>
      )}
      {unlisted && b.library?.problem && (
        <>
          <p className="engine-problem">
            <SettingsText store={store} text={b.library.problem} />
          </p>
          <button className="pill engine-install" onClick={() => void act.library.refresh(b.id)}>
            <span>重新获取引擎版本</span>
          </button>
        </>
      )}
      {/* Kept when not installed too: a setting, such as the address of an engine of the user's own, may be what it needs. */}
      <div className="engine-actions">
        <CardAction label={open === 'logs' ? '收起日志' : '日志'} expanded={open === 'logs'} onClick={() => toggle('logs')}>
          <Log />
        </CardAction>
        {/* Its plugin's code is no step towards installing it, which is what a card not installed is about. */}
        {plugin && state !== 'absent' && <Reveal path={plugin.dir} label="打开文件夹" link="link engine-action" />}
        {records ? (
          <span className="engine-action">
            <CardAction
              label={open === 'performance' ? '收起性能详情' : '性能详情'}
              expanded={open === 'performance'}
              onClick={() => toggle('performance')}
            >
              <Clock />
            </CardAction>
            <Chip>{performanceSummary(b, devices)}</Chip>
          </span>
        ) : b.local && b.machine === undefined ? (
          <Chip>暂无实测</Chip>
        ) : null}
        {(envs.length > 0 || runtimes.length > 0) && (
          <CardAction
            label={open === 'runtimes' ? '收起运行环境' : '运行环境'}
            expanded={open === 'runtimes'}
            onClick={() => toggle('runtimes')}
          >
            <Layers />
          </CardAction>
        )}
        {down && (
          <CardAction label="重试" onClick={() => void act.library.use(down.id, b.id)}>
            <Again />
          </CardAction>
        )}
        {installing?.paused && open !== 'more' && (
          <CardAction label="继续" onClick={() => void act.library.download(installing.id, b.id)}>
            <Play playing={false} />
          </CardAction>
        )}
        {installing && open !== 'more' && (
          <CardAction label="取消安装" onClick={() => void act.library.cancel(installing.id, b.id)}>
            <Close size={16} />
          </CardAction>
        )}
        {(b.library || configurable) && (
          <CardAction label={open === 'more' ? '收起版本与设置' : '版本与设置'} expanded={open === 'more'} onClick={() => toggle('more')}>
            <Settings />
          </CardAction>
        )}
        {/* How it takes newer builds is a choice of an engine that is there: not while its first build comes in. */}
        {state !== 'installing' && builds.some((i) => i.state !== 'available') && (
          <label className="engine-update">
            更新
            <Choice
              value={b.update ?? 'notify'}
              options={UPDATE_CHOICES}
              onChange={(policy) => void api.setEngineUpdate(b.id, policy as UpdatePolicy).catch(act.failed)}
            />
          </label>
        )}
      </div>
      {open === 'logs' && (
        <div className="engine-log">
          <LogPanel store={store} source={b.plugin} />
        </div>
      )}
      {open === 'runtimes' && (
        <div className="engine-details">
          <EngineRuntimes store={store} b={b} />
        </div>
      )}
      {open === 'more' && <EngineDetails store={store} b={b} settings={plugin?.settings} credentials={credentials} />}
      {records && open === 'performance' && <PerformanceDetails store={store} b={b} devices={devices} />}
    </Card>
  )
}

/**
 * An install under way: the engine build's download and each Python environment being built, as one bar in parts, and
 * how much of the build has come, which a bar of one part, with no legend, would not say.
 */
function Installing({ item, envs }: { item: LibraryItem | undefined; envs: EnvInfo[] }) {
  const progress = item?.progress
  // A speed of 0 is a stall, not a speed: it is left out, as before any is measured.
  const speed = (!item?.paused && progress?.bytesPerSecond) || undefined
  const percent = (fraction: number) => `${Math.round(fraction * 100)}%`
  const fraction = progress?.fraction ?? 0
  const building = envs.filter((e) => e.state === 'installing')
  // An environment's size is not known before it is built, so every part takes an equal share of the bar.
  const parts = [
    ...(item ? [{ key: item.id, size: 1, progress: fraction, legend: `${item.name} ${percent(fraction)}` }] : []),
    ...building.map((e) => ({
      key: e.id,
      size: 1,
      progress: e.progress?.fraction ?? 0,
      legend: `${e.name} ${percent(e.progress?.fraction ?? 0)}`,
      tone: 'info' as const,
    })),
  ]
  return (
    <>
      <SegmentedProgress parts={parts} label="安装进度" />
      {item && (
        <span className="engine-stats">
          <Stat label="已下载" mono>
            {item.size ? `${bytes(fraction * item.size)} / ${bytes(item.size)}` : percent(fraction)}
          </Stat>
          {speed !== undefined && (
            <Stat label="速度" mono>
              {bytes(speed)}/s
            </Stat>
          )}
          {!item.paused && progress?.etaSeconds !== undefined && (
            <Stat label="剩余" mono>
              约 {Math.ceil(progress.etaSeconds)} 秒
            </Stat>
          )}
        </span>
      )}
    </>
  )
}

/**
 * What a card unfolds to: the engine builds to install, use or remove, its node packs, its plugin's settings, and its
 * credentials, such as the address and login of an engine the user runs: an engine's plugin shows them only here.
 */
function EngineDetails({
  store,
  b,
  settings,
  credentials,
}: {
  store: Store
  b: BackendSummary
  settings?: PluginInfo['settings']
  credentials?: PluginInfo['credentials']
}) {
  const [all, setAll] = useState(false)
  const builds = engineBuilds(b)
  // The builds that matter here: the one suggested for this GPU and any the user has; the rest on request.
  const mine = builds.filter((i) => i.recommended || i.active || i.state !== 'available')
  return (
    <div className="engine-details">
      {builds.length > 0 && (
        <Group title="引擎版本">
          <ul className="library">
            {(all ? builds : mine).map((item) => (
              <LibraryRow key={item.id} item={item} backend={b.id} store={store} />
            ))}
          </ul>
          {builds.length > mine.length && (
            <button className="library-more link" onClick={() => setAll(!all)}>
              {all ? (
                '收起'
              ) : (
                <>
                  显示全部
                  <CountBadge count={builds.length - mine.length} />
                </>
              )}
            </button>
          )}
        </Group>
      )}
      {b.library && <NodePacks library={b.library} backend={b.id} />}
      {settings && settings.length > 0 && (
        <Group title="引擎设置">
          {settings.map((setting) => (
            <PluginSettingRow key={setting.key} store={store} setting={setting} />
          ))}
        </Group>
      )}
      {credentials && credentials.length > 0 && (
        <Group title="连接">
          {credentials.map((c) => (
            <CredentialRow key={c.key} c={c} />
          ))}
        </Group>
      )}
      {b.library && <Refreshed library={b.library} backend={b.id} />}
    </div>
  )
}

/** When the list of downloads was refreshed, or why it could not be, with a way to check again. */
function Refreshed({ library, backend }: { library: LibraryState; backend: string }) {
  return (
    <Foot text={library.problem ?? (library.refreshed ? `列表更新于 ${dateTime(library.refreshed)}` : undefined)} bad={!!library.problem}>
      <button className="link" onClick={() => void act.library.refresh(backend)}>
        检查更新
      </button>
    </Foot>
  )
}

/** The engine's node packs: those installed, and those its workflows need, to install. */
export function NodePacks({ library, backend }: { library: LibraryState; backend: string }) {
  const packs = library.items.filter((i) => i.kind === 'node')
  if (!packs.length) return null
  return (
    <Group title="节点包" note="节点包是 Python 代码，会以你的权限运行；安装前会先询问。">
      <ul className="library">
        {packs.map((item) => (
          <LibraryRow key={item.id} item={item} backend={backend} />
        ))}
      </ul>
    </Group>
  )
}

/** A cloud platform: whether it takes its key, what is left and spent there, and the key itself. */
/** A cloud platform's card; `keyed` when the page may save its keys, which shows where they would be otherwise. */
function PlatformCard({ store, b, plugin, keyed }: { store: Store; b: BackendSummary; plugin?: PluginInfo; keyed: boolean }) {
  const [replacing, setReplacing] = useState(false)
  const [clearing, setClearing] = useState(false)
  const [checking, setChecking] = useState(false)
  const [hint, setHint] = useState<string | null>(null)
  const doc = useStore(store, (s) => s.doc)
  const state = platformState(b)
  const asked = checking || b.checking === true
  // A platform the kernel refused, as for a 质量 its plugin does not map, or whose plugin offers it not, runs nothing
  // whatever its key: the card says so and why, before anything about the key.
  const refusal = b.ready ? undefined : b.problem
  const look: Look = refusal
    ? { tone: 'neutral', label: BLOCKED.unsupported, tip: blockedTip('unsupported', refusal) }
    : asked
      ? { tone: 'info', label: '检查中' }
      : PLATFORM_LOOK[state]
  const secret = plugin?.credentials.find((c) => c.type === 'secret')
  const others = plugin?.credentials.filter((c) => c !== secret) ?? []
  const spent = monthSpent(doc, b.id, new Date())
  const check = () => {
    setChecking(true)
    return (
      api
        .checkKey(b.id)
        // A refusal the platform gave before still shows, so only this says the check asked for did not get through.
        .then((found) => {
          if (found.state === 'unknown' && found.offline) toast(`连不上「${b.name}」，没能重新检查密钥`)
        })
        .catch(act.failed)
        .finally(() => setChecking(false))
    )
  }
  // The kernel asks the platform about a key once it is saved, and the card shows that check (`b.checking`).
  const save = (value: string) => {
    if (!plugin || !secret || !value.trim()) return
    setHint(null)
    void api
      .saveCredential(plugin.id, secret.key, value)
      .then(() => setReplacing(false))
      .catch(act.failed)
  }
  return (
    <Card className={`engine-card platform ${refusal ? 'refused' : state}`}>
      <header className="engine-card-head">
        <h4>{b.name}</h4>
        <Status tone={look.tone} tip={look.tip}>
          {look.label}
        </Status>
      </header>
      <span className="engine-stats">
        {b.key?.state === 'valid' && b.key.balance && (
          <Stat label="余额" mono>
            {money(b.key.balance)}
          </Stat>
        )}
        {/* As an engine's: a platform runs its models only with a key it takes or has not refused yet. */}
        {!refusal && !asked && (state === 'valid' || state === 'unchecked') && b.modelCount !== undefined && (
          <Stat label="可运行">{b.modelCount} 个模型</Stat>
        )}
        {/* Only the open project's pictures say what they cost: what other projects spent is not counted. */}
        <Stat label="本项目本月" mono>
          {spent.length ? spent.map(money).join(' + ') : '暂无'}
        </Stat>
      </span>
      {refusal && (
        <p className="engine-problem bad">
          <SettingsText store={store} text={refusal} />
        </p>
      )}
      {b.key && 'reason' in b.key && b.key.reason && (
        <p className={b.key.state === 'invalid' ? 'engine-problem bad' : 'engine-problem'}>{b.key.reason}</p>
      )}
      {secret && !keyed && (
        <Unavailable look="pref-input" reason="admin">
          {secret.title}
        </Unavailable>
      )}
      {secret &&
        keyed &&
        (secret.saved && !replacing ? (
          <div className="engine-actions">
            <span className="platform-key ui-mono">{hint ? `•••• ${hint}` : '••••••••'}</span>
            {!hint && (
              <IconButton
                label="显示末四位"
                onClick={() => void api.credentialHint(secret.plugin, secret.key).then((h) => setHint(h ?? '密钥过短，不显示'), act.failed)}
              >
                <Eye />
              </IconButton>
            )}
            <IconButton label="检查密钥" disabled={asked} onClick={() => void check()}>
              <Again />
            </IconButton>
            <IconButton label="更换密钥" onClick={() => setReplacing(true)}>
              <Key />
            </IconButton>
            {clearing ? (
              <span className="links">
                <button
                  className="link bad"
                  onClick={() => {
                    setClearing(false)
                    void api.saveCredential(secret.plugin, secret.key, '').catch(act.failed)
                  }}
                >
                  确认清除
                </button>
                <button className="link quiet-link" onClick={() => setClearing(false)}>
                  取消
                </button>
              </span>
            ) : (
              <IconButton label="清除密钥" onClick={() => setClearing(true)}>
                <Trash />
              </IconButton>
            )}
            {/* A key not known to be taken may need a new one, which the platform's page gives, as the empty field links it. */}
            {state !== 'valid' && secret.getKeyUrl && <GetKey href={secret.getKeyUrl} />}
          </div>
        ) : (
          <KeyField
            title={secret.title}
            hint={secret.description}
            getKeyUrl={secret.getKeyUrl}
            save={save}
            {...(secret.saved && { cancel: () => setReplacing(false) })}
          />
        ))}
      {keyed && others.length > 0 && (
        <div className="engine-details platform-fields">
          {others.map((c) => (
            <CredentialRow key={c.key} c={c} />
          ))}
        </div>
      )}
    </Card>
  )
}

/** The platform's page where a person gets a key, opened in the browser. */
export const GetKey = ({ href }: { href: string }) => (
  <a className="link" href={href} target="_blank" rel="noreferrer">
    获取密钥
  </a>
)

/**
 * Where a key is pasted: a paste is saved and checked at once, as a key is pasted far more often than typed; typed, it
 * waits for Enter or 保存. `hint` is the plugin's sentence on where to get one, and `getKeyUrl` the page where it is got.
 * Given `cancel`, it replaces a saved key, which 取消 or Escape keeps: the field takes the focus, so Escape is its own.
 */
function KeyField({
  title,
  hint,
  getKeyUrl,
  save,
  cancel,
}: {
  title: string
  hint?: string | undefined
  getKeyUrl?: string | undefined
  save(value: string): void
  cancel?: () => void
}) {
  const [draft, setDraft] = useState('')
  const paste = (e: ClipboardEvent<HTMLInputElement>) => {
    const text = e.clipboardData.getData('text/plain')
    if (!text.trim()) return
    e.preventDefault()
    setDraft('')
    save(text)
  }
  const typed = () => {
    save(draft)
    setDraft('')
  }
  return (
    <div className="platform-key-field">
      <span className="platform-key-row">
        <SecretInput
          value={draft}
          aria-label={title}
          placeholder={pasteText(title)}
          autoFocus={cancel !== undefined}
          onChange={(e) => setDraft(e.currentTarget.value)}
          onPaste={paste}
          onKeyDown={(e) => {
            if (isEnter(e) && draft.trim()) typed()
            if (e.key !== 'Escape' || !cancel) return
            // The key kept, not the place left: the place takes an Escape that reaches the window.
            e.stopPropagation()
            cancel()
          }}
        />
        {draft.trim() && (
          <button className="link" onClick={typed}>
            保存
          </button>
        )}
        {cancel && (
          <button className="link quiet-link" onClick={cancel}>
            取消
          </button>
        )}
      </span>
      {(hint || getKeyUrl) && (
        <span className="platform-key-help">
          {hint && <small>获取方法：{hint}</small>}
          {getKeyUrl && <GetKey href={getKeyUrl} />}
        </span>
      )}
    </div>
  )
}

/**
 * What the open project has spent, and the budget a run that would go past asks first against, as a meter once it
 * is set. Amounts are kept per currency: there are no exchange rates to add them up by.
 */
function Spend({ store }: { store: Store }) {
  const [preferences, save] = usePreferences(store)
  // A subscription's calls cost nothing each, so they are recorded at nothing: a currency only they are in is left out.
  const llm = useStore(store, (s) => s.llmSpent).filter((c) => c.amount > 0)
  const spent = useProjectSpent(store).filter((c) => c.amount > 0)
  const prices = useStore(store, (s) => s.backend.models).flatMap((m) => m.prices ?? [])
  const { budget } = preferences
  const [currency, setCurrency] = useState(budget?.currency ?? spent[0]?.currency ?? 'CNY')
  const currencies = [...new Set(['CNY', 'USD', ...spent.map((c) => c.currency), ...prices.map((p) => p.currency), currency])]
  const inBudget = budget ? (spent.find((c) => c.currency === budget.currency)?.amount ?? 0) : 0
  return (
    <Group title="花费" note="每次生成、模型对话和平台试用都记录花费；不同币种分别累计，不做换算。">
      {budget && (
        <Row label="本项目预算">
          <span className="engines-budget">
            <Meter
              max={budget.amount}
              label="已用"
              valueText={`${money({ amount: inBudget, currency: budget.currency })} / ${money(budget)}`}
              segments={[{ value: inBudget, tone: inBudget > budget.amount ? 'danger' : 'accent' }]}
            />
          </span>
        </Row>
      )}
      <Row label="本项目已花费">
        <span>{spent.length ? spent.map(money).join(' + ') : '暂无'}</span>
      </Row>
      {llm.length > 0 && (
        <Row label="对话与试用">
          <span>{llm.map(money).join(' + ')}</span>
        </Row>
      )}
      <Row label="项目预算" note="预计花费超出项目预算时先提醒；留空则不提醒。">
        <input
          className="pref-input budget"
          key={String(budget?.amount)}
          defaultValue={budget?.amount ?? ''}
          inputMode="decimal"
          placeholder="不限"
          aria-label="预算金额"
          onKeyDown={(e) => isEnter(e) && e.currentTarget.blur()}
          onBlur={(e) => {
            const amount = typedAmount(e.currentTarget.value)
            if (amount === null) save({ budget: null })
            else if (amount !== undefined) save({ budget: { amount, currency } })
            else e.currentTarget.value = String(budget?.amount ?? '')
          }}
        />
        <Choice
          label="币种"
          value={currency}
          options={currencies.map((c) => ({ value: c, label: c }))}
          onChange={(c) => {
            setCurrency(c)
            if (budget) save({ budget: { ...budget, currency: c } })
          }}
        />
      </Row>
    </Group>
  )
}
