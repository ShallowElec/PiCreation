/**
 * The 插件 place: the plugins on this machine and the ones the catalog offers, a tab each, and a page of its own for each
 * plugin. A plugin's page says where it stands, its settings with the
 * sections it declares, what it brings, the programs it runs, and its version.
 */
import { use, useEffect, useMemo, useState } from 'react'
import {
  STRUCK_REASON,
  type BackendSummary,
  type CatalogPlugin,
  type Contribution,
  type EnvInfo,
  type PluginCatalogInfo,
  type PluginInfo,
  type PluginProcess,
  type Plugins,
} from '@picreation/kernel/shared/api'
import { engineState, ownMachine, platformState } from '@picreation/kernel/shared/standing'
import type { Worded } from '@picreation/kernel/shared/reason'
import type { Kind } from '@picreation/plugin-api'
import * as act from '../../actions'
import { RepairLink } from '../../agent/Receipt'
import { api } from '../../bridge'
import { Close, Code, Download, Engine, FolderOpen, Globe, IconButton, Trash } from '../../icons'
import { dateTime } from '../../labels'
import { jump, PLACE_NAMES, placeAt, type Where } from '../../places/places'
import { Slide } from '../../places/Slide'
import { PlaceScrollContext, useBackTo, useStepIn } from '../../places/stepIn'
import { Reveal } from '../Reveal'
import { Said } from '../../said'
import { useStore, type State, type Store } from '../../store'
import { toast } from '../../toast'
import { SearchField, Switch, Tabs } from '../../ui/inputs'
import { Chip, CountBadge, Stat, Status, type Tone } from '../../ui/labels'
import { ENGINE_LOOK, PLATFORM_LOOK } from './Engine'
import { CredentialRow, PluginSettingRow, useFieldMarks } from './pluginFields'
import { bytes, Foot, Group, Row } from './primitives'
import type { SectionDef } from './sections'

/** What each state of a plugin is called, as its page and the cards of what it provides say. */
export const PLUGIN_STATE: Record<PluginInfo['state'], string> = {
  starting: '启动中',
  active: '运行中',
  failed: '启动失败',
  crashed: '已崩溃',
  // Not 已停用 as for `off`: its switch stays on, so the pill names what stopped it.
  struck: '多次崩溃',
  off: '已停用',
  idle: '无需运行',
  blocked: '已封禁',
}

const STATE_TONE: Record<PluginInfo['state'], Tone> = {
  starting: 'info',
  active: 'ok',
  failed: 'danger',
  crashed: 'warn',
  struck: 'danger',
  off: 'neutral',
  idle: 'neutral',
  blocked: 'danger',
}

const PROCESS_STATE: Record<PluginProcess['state'], string> = {
  idle: '未启动',
  starting: '启动中',
  ready: '运行中',
  backoff: '待重启',
  exited: '已退出',
}

const PROCESS_TONE: Record<PluginProcess['state'], Tone> = {
  idle: 'neutral',
  starting: 'info',
  ready: 'ok',
  backoff: 'warn',
  exited: 'neutral',
}

/** The states in which a plugin runs nothing, or not as it should, which its row and the 已安装 tab mark. */
const BAD = new Set<PluginInfo['state']>(['failed', 'crashed', 'struck', 'blocked'])

const troubled = (p: PluginInfo) => p.repair !== undefined || BAD.has(p.state)

const CATEGORIES = ['本地引擎', '推理服务', '云端平台', '模型与下载', '创作工具', '系统与扩展'] as const
const FILTERS = ['全部', ...CATEGORIES] as const
type Category = (typeof FILTERS)[number]

interface PluginFilter {
  category: Category
  query: string
  /** A search spans all categories until narrowed, without changing where clearing it goes back to. */
  within?: Category
}

// These engines can connect to an inference service rather than running the model themselves.
const SERVICES = new Set(['picreation.a1111', 'picreation.comfyui', 'picreation.diffusion-servers'])

function categoryOf(p: PluginInfo, entries: readonly Contribution[], backends: readonly BackendSummary[]): (typeof CATEGORIES)[number] {
  if (SERVICES.has(p.id)) return '推理服务'
  // Declarations and the provider's key link survive a disabled plugin; its live backend does not.
  if (entries.some((e) => e.kind === 'backends')) {
    if (p.credentials.some((c) => c.getKeyUrl) || backends.some((b) => b.plugin === p.id && b.cloud && ownMachine(b))) return '云端平台'
    return '本地引擎'
  }
  if (entries.some((e) => e.kind === 'sites' || e.kind === 'mirrors' || e.kind === 'modelFamilies')) return '模型与下载'
  if (entries.some((e) => e.kind === 'editSteps' || e.kind === 'exporters')) return '创作工具'
  return '系统与扩展'
}

/** Where an installed plugin stands, as its state pill says it. */
function stateText(p: Pick<PluginInfo, 'state' | 'restartIn' | 'repair'>): string {
  if (p.repair) return '待修复'
  if (p.state === 'crashed' && p.restartIn !== undefined) return `已崩溃，${Math.ceil(p.restartIn / 1000)} 秒后重启`
  return PLUGIN_STATE[p.state]
}

/**
 * Why it does not run as it should, under its state: for a provider an agent wrote, what the platform said last. The
 * kernel gives no reason for a plugin struck off after its crashes, so the row says it and how to try again.
 */
const whyText = (p: PluginInfo): string | undefined =>
  p.repair ? p.repair.errors.at(-1) : (p.reason ?? (p.state === 'struck' ? STRUCK_REASON : undefined))

/**
 * The catalog as the kernel has it, asked again whenever the plugins change, since what is installed decides what it
 * offers, and when asked to retry; why it could not be read, while it could not.
 */
function useCatalog(plugins: Plugins): { catalog: PluginCatalogInfo | null; failed: Worded | null; retry(): void } {
  const [read, setRead] = useState<{ catalog: PluginCatalogInfo | null; failed: Worded | null }>({ catalog: null, failed: null })
  const [asked, setAsked] = useState(0)
  useEffect(() => {
    let current = true
    api.pluginCatalog().then(
      (catalog) => current && setRead({ catalog, failed: null }),
      (error: unknown) => current && setRead((r) => ({ ...r, failed: act.wordsOf(error) })),
    )
    return () => {
      current = false
    }
  }, [plugins, asked])
  return { ...read, retry: () => setAsked((n) => n + 1) }
}

/**
 * What the catalog offers beside the plugins on this machine: the update for each one it has a newer version of, by
 * id, and the plugins not installed.
 */
function catalogRows(catalog: PluginCatalogInfo): { updates: Map<string, CatalogPlugin>; installable: CatalogPlugin[] } {
  return {
    updates: new Map(catalog.plugins.filter((e) => e.update).map((e) => [e.id, e])),
    installable: catalog.plugins.filter((e) => e.installed === undefined),
  }
}

/** What can be done about where a plugin stands, beside its state: have the agent repair it. */
function PluginActions({ store, plugin: p }: { store: Store; plugin: PluginInfo }) {
  if (!p.repair) return null
  return (
    <span className="links">
      <RepairLink store={store} plugin={{ ...p, repair: p.repair }} />
    </span>
  )
}

/** The catalog's update for a plugin, offered on the plugin's page. */
function UpdateRow({ store, plugin: p, update }: { store: Store; plugin: PluginInfo; update: CatalogPlugin | undefined }) {
  const installing = useStore(store, (s) => s.installing.has(p.id))
  return (
    <Row label="版本" note={update ? `插件目录有新版本 v${update.version}。` : undefined}>
      <span className="links">
        <span className="ui-mono">{`v${p.version}`}</span>
        {update &&
          (installing ? (
            <span className="quiet">正在更新…</span>
          ) : (
            <button className="link" onClick={() => void act.updateFromCatalog(store, update)}>
              {`更新到 v${update.version}`}
            </button>
          ))}
      </span>
    </Row>
  )
}

/**
 * Where a plugin that runs as it should stands in the words of what it gives the person: the engine or platform it
 * provides on this machine and where that stands, as 引擎与平台 says it, such as 提供 MOSS 本地引擎（未安装）. That its
 * process runs says nothing of that. None for a plugin that provides no one engine or platform here.
 */
function provided(p: PluginInfo, backends: readonly BackendSummary[], envs: readonly EnvInfo[]): { tone: Tone; text: string } | null {
  if (p.repair || (p.state !== 'active' && p.state !== 'idle')) return null
  const [b, ...more] = backends.filter((x) => x.plugin === p.id && ownMachine(x))
  if (!b || more.length) return null
  const look = b.cloud
    ? PLATFORM_LOOK[platformState(b)]
    : ENGINE_LOOK[
        engineState(
          b,
          envs.filter((e) => e.plugin === p.id),
        )
      ]
  const name = b.ownName ?? b.name
  return { tone: look.tone, text: `提供${/^[A-Za-z0-9]/.test(name) ? ' ' : ''}${name}（${look.label}）` }
}

/** Where plugin `p` stands, as its pill says it: what it provides and how that stands, else its own state. */
function StatePill({ p, backends, envs }: { p: PluginInfo; backends: readonly BackendSummary[]; envs: readonly EnvInfo[] }) {
  const gives = provided(p, backends, envs)
  if (gives) return <Status tone={gives.tone}>{gives.text}</Status>
  return <Status tone={p.repair ? 'danger' : STATE_TONE[p.state]}>{stateText(p)}</Status>
}

/**
 * Nothing holds a plugin back from what the app can do, so the person reads it once, before turning one on: one installed
 * and off, or one the catalog or the installs from a file would bring, which is on at once.
 */
function RiskNotice({ store }: { store: Store }) {
  return (
    <Group>
      <Row label="第三方插件拥有和应用相同的权限，只安装信任的插件。">
        <IconButton label="知道了" onClick={() => act.savePreferences(store, { pluginsNoticed: true })}>
          <Close />
        </IconButton>
      </Row>
    </Group>
  )
}

/**
 * The 插件 place, at `where`: a plugin's page when it names a plugin or a section one declares, or the tabs, 已安装 and 插件目录, each with its count. `sections` are the place's, as the page's token may see them.
 */
export function PluginsPlace({ store, where, sections }: { store: Store; where: Where; sections: readonly SectionDef[] }) {
  const info = useStore(store, (s) => s.plugins)
  const read = useCatalog(info)
  // The list unmounts when a plugin's page slides in. Returning to its row needs the same list.
  const [filter, setFilter] = useState<PluginFilter>({ category: '全部', query: '' })
  const { updates, installable } = catalogRows(read.catalog ?? { plugins: [] })
  const needsRiskNotice = useStore(store, () => act.needsPluginRiskNotice(store))
  const unread = needsRiskNotice && (info.allowsUnlisted || info.plugins.some((p) => !p.builtIn) || installable.some((e) => !e.blocked))
  if (!sections.some((s) => s.id === 'plugins')) return null
  const at = sections.find((s) => s.id === where.section)
  const wanted = info.plugins.find((p) => p.id === (where.plugin ?? at?.plugin))
  // A page a settings search opened goes back to the search, not to a list it was never opened from.
  const back = () => store.set({ place: where.from ?? placeAt('plugins') })
  const view = wanted ? `plugin:${wanted.id}` : 'list'
  const tab = at?.id === 'catalog' ? 'catalog' : 'plugins'
  const draw = (view: string) => {
    if (view === 'list')
      return (
        <div className="plugins-place">
          <Tabs
            label="插件"
            value={tab}
            // The other tab is still this place, so it keeps the way back to where a link came from, as a section does.
            onChange={(section) => store.set({ place: { ...placeAt(section), ...(where.from && { from: where.from }) } })}
            tabs={[
              {
                value: 'plugins',
                label: '已安装',
                count: info.plugins.length,
                ...(info.plugins.some(troubled) && { countTone: 'danger' }),
              },
              { value: 'catalog', label: '插件目录', ...(read.catalog && { count: installable.length }) },
            ]}
          />
          {unread && <RiskNotice store={store} />}
          {/* The tabs stay put while the one chosen comes in from below or above, by its place beside the other. */}
          <Slide view={tab} spot={(t) => ({ depth: 0, order: t === 'catalog' ? 1 : 0 })}>
            {(t) => (
              <div role="tabpanel" aria-label={t === 'catalog' ? '插件目录' : '已安装'}>
                {t === 'catalog' ? (
                  <CatalogTab store={store} read={read} installable={installable} />
                ) : (
                  <InstalledTab store={store} info={info} updates={updates} filter={filter} onFilter={setFilter} />
                )}
              </div>
            )}
          </Slide>
        </div>
      )
    const shown = info.plugins.find((p) => `plugin:${p.id}` === view)
    return (
      shown && (
        <PluginPage
          store={store}
          plugin={shown}
          sections={sections.filter((s) => s.plugin === shown.id)}
          update={updates.get(shown.id)}
          onBack={back}
        />
      )
    )
  }
  // A plugin's page lies a step in from the lists: they come in from the side and go back out that way.
  return (
    <Slide view={view} spot={(v) => ({ depth: v === 'list' ? 0 : 1, order: 0 })}>
      {draw}
    </Slide>
  )
}

/**
 * The way back to the lists from a page a step in, which the place's head and Escape take before the place goes back to
 * the canvas, to the row the page was opened from.
 */
const useBackToList = (onBack: () => void) => useBackTo('plugin-page', useStepIn(onBack))

/**
 * 已安装: each plugin on this machine, a row each that opens its page, with its state and its switch; the folders that
 * look like plugins but cannot be read; and, for a kernel that allows it, installing from a folder or an archive.
 */
function InstalledTab({
  store,
  info,
  updates,
  filter,
  onFilter,
}: {
  store: Store
  info: Plugins
  updates: Map<string, CatalogPlugin>
  filter: PluginFilter
  onFilter(filter: PluginFilter): void
}) {
  const { plugins, problems, allowsUnlisted } = info
  const scroll = use(PlaceScrollContext)
  const entries = useStore(store, (s) => s.contributions.entries)
  const byPlugin = useMemo(() => Map.groupBy(entries, (e) => e.plugin), [entries])
  const backends = useStore(store, (s) => s.backend.backends)
  const envs = useStore(store, (s) => s.envs)
  const q = filter.query.trim().toLowerCase()
  const listed = q
    ? plugins.filter((p) => p.name.toLowerCase().includes(q) || p.description?.toLowerCase().includes(q) || p.id.toLowerCase().includes(q))
    : plugins
  const groups = Object.groupBy(listed, (p) => categoryOf(p, byPlugin.get(p.id) ?? [], backends))
  const selected = q ? (filter.within ?? '全部') : filter.category
  const shown = selected === '全部' || groups[selected] ? selected : '全部'
  const choose = (category: Category) => {
    if (category === shown) return
    onFilter(q ? { ...filter, within: category } : { ...filter, category })
    scroll.to(0)
  }
  // A server's worker installs no plugin from a path of its own, only an archive sent from here.
  const onServer = useStore(store, (s) => s.serverState !== undefined)
  // A plugin's page goes back to its `from`, else to the list: a list a link opened is that `from`, which keeps its 返回.
  const open = (where: Where) => {
    const list = store.state.place
    store.set({ place: list.from ? { ...where, from: list } : where })
  }
  const install = (kind: 'folder' | 'archive') =>
    void act.installPlugin(kind, onServer).then((name) => name && toast(`已安装「${name}」`), act.failed)
  const row = (p: PluginInfo) => {
    const why = whyText(p)
    const update = updates.get(p.id)
    return (
      <li key={p.id} className={`library-item plugin${p.enabled ? '' : ' off'}`}>
        <button className="plugin-open" aria-label={p.name} onClick={() => open(placeAt('plugins', p.id))}>
          <span className="library-name">
            {p.name}
            <Chip>{p.builtIn ? '内置' : `v${p.version}`}</Chip>
          </span>
          {/* Where it stands matters more than what it does while it does not run as it should. */}
          {why ? <small className={troubled(p) ? 'bad' : ''}>{why}</small> : p.description && <small>{p.description}</small>}
        </button>
        <span className="plugin-tags">
          {update && <Chip tone="info">{`可更新到 v${update.version}`}</Chip>}
          <PluginActions store={store} plugin={p} />
          <StatePill p={p} backends={backends} envs={envs} />
        </span>
        <Switch checked={p.enabled} label={`启用「${p.name}」`} onChange={(on) => act.enablePlugin(store, p, on)} />
      </li>
    )
  }
  return (
    <>
      <div className="installed-plugins">
        <SearchField
          label="搜索插件"
          placeholder="名称、说明、标识"
          value={filter.query}
          onChange={(query) => onFilter({ category: filter.category, query })}
        />
        <nav className="plugin-nav" aria-label="插件分类">
          {FILTERS.map((name) => {
            const count = name === '全部' ? listed.length : (groups[name]?.length ?? 0)
            return (
              <button
                key={name}
                type="button"
                aria-label={name}
                aria-description={`${count} 个插件`}
                aria-pressed={shown === name}
                disabled={name !== '全部' && !count}
                onClick={() => choose(name)}
              >
                {name}
                <span>{count}</span>
              </button>
            )
          })}
        </nav>
        <div className="plugin-groups">
          {CATEGORIES.map((name) => {
            const rows = groups[name]
            if (!rows || (shown !== '全部' && shown !== name)) return null
            return (
              <section className="plugin-group" key={name}>
                <header>
                  <h2>{name}</h2>
                  <span>状态</span>
                  <span>启用</span>
                </header>
                <ul className="library" aria-label={name}>
                  {rows.map(row)}
                </ul>
              </section>
            )
          })}
          {!listed.length && (q ? <Row label="没有找到插件" note="换个名称或标识再试。" /> : <Row label="尚未安装插件" />)}
        </div>
      </div>
      {problems.length > 0 && (
        <Group title="无法加载的插件" note="以下文件夹的结构类似插件，但无法读取其清单。">
          <ul className="library">
            {problems.map((p) => (
              <li key={p.dir} className="library-item failed">
                <div className="library-text">
                  <span className="path">{p.dir}</span>
                  <small>{p.reason}</small>
                  {p.detail && <Said text={p.detail} />}
                </div>
              </li>
            ))}
          </ul>
        </Group>
      )}
      {/* Only a kernel started to install from elsewhere does, so the page cannot open installs to any folder. */}
      {allowsUnlisted && (
        <Foot text="未经插件目录审查">
          {!onServer && (
            <button className="link" onClick={() => install('folder')}>
              从文件夹安装…
            </button>
          )}
          <button className="link" onClick={() => install('archive')}>
            从压缩包安装…
          </button>
        </Foot>
      )}
    </>
  )
}

/** 插件目录: the plugins the catalog offers that are not on this machine, or why there are none to show. */
function CatalogTab({ store, read, installable }: { store: Store; read: ReturnType<typeof useCatalog>; installable: CatalogPlugin[] }) {
  const installing = useStore(store, (s) => s.installing)
  const { catalog, failed, retry } = read
  const again = (
    <button className="link" onClick={retry}>
      重新读取
    </button>
  )
  if (!catalog)
    return (
      <Group>
        {failed ? (
          <Row label="无法读取插件目录" note={failed.message} detail={failed.detail && <Said text={failed.detail} />}>
            {again}
          </Row>
        ) : (
          <Row label="正在读取插件目录…" />
        )}
      </Group>
    )
  if (!catalog.generated)
    return (
      <Group>
        <Row label="尚未获取插件目录" note="联网后会自动读取。">
          {again}
        </Row>
      </Group>
    )
  return (
    <Group note={`目录更新于 ${dateTime(catalog.generated)}。`}>
      {installable.length === 0 ? (
        <Row label="插件目录中的插件都已安装" />
      ) : (
        <ul className="library">
          {installable.map((e) => (
            <li key={e.id} className="library-item plugin">
              <div className="library-text">
                <span className="library-name">
                  {e.name}
                  <Chip>{`v${e.version}`}</Chip>
                </span>
                {e.description && <small>{e.description}</small>}
                {e.blocked ? (
                  <small className="bad">已封禁：{e.blocked}</small>
                ) : (
                  <span className="library-facts">
                    <Stat label="标识" code>
                      {e.id}
                    </Stat>
                    {e.license && <Stat label="许可证">{e.license}</Stat>}
                    <Stat label="大小" mono>
                      {bytes(e.size)}
                    </Stat>
                  </span>
                )}
              </div>
              {!e.blocked &&
                (installing.has(e.id) ? (
                  <span className="quiet">正在安装…</span>
                ) : (
                  <IconButton label="安装" onClick={() => void act.installFromCatalog(store, e.id)}>
                    <Download />
                  </IconButton>
                ))}
            </li>
          ))}
        </ul>
      )}
    </Group>
  )
}

/**
 * The kinds a plugin's page lists under what it brings, with their names. The settings, the sections and the parts of
 * the page a plugin adds to are on the page themselves or show where they are used.
 */
/** Each kind a plugin brings, with what it is called and, for one whose entries a data file names, the section listing them. */
const BRINGS: [Kind, string, string?][] = [
  ['backends', '运行位置'],
  ['modelFamilies', '基础模型'],
  ['editSteps', '编辑步骤'],
  ['sites', '模型网站', 'sites'],
  ['agentTools', 'Agent 工具'],
  ['agentProviders', 'Agent 提供商'],
  ['components', '运行环境', 'engine'],
  ['pythonEnvs', 'Python 运行环境', 'engine'],
  ['mirrors', '下载源', 'network'],
  ['importers', '导入格式'],
  ['exporters', '导出格式'],
  ['toolFolders', '模型文件夹'],
  ['nodeTypes', '卡片类型'],
  ['commands', '命令'],
]

/** What an entry is called; one declared in a data file, such as a site, carries no name until the file is read. */
function nameOf({ data }: Contribution): string | undefined {
  if ('name' in data && typeof data.name === 'string') return data.name
  if ('title' in data && typeof data.title === 'string') return data.title
  return undefined
}

/** What `plugin` brings, by kind, each with its entries' names where they have them; the models its engines run first. */
function brought(
  entries: readonly Contribution[],
  backend: State['backend'],
  plugin: string,
): { label: string; count: number; names: string[]; listed?: string }[] {
  const own = entries.filter((e) => e.plugin === plugin)
  const backends = new Set(backend.backends.filter((b) => b.plugin === plugin).map((b) => b.id))
  const models = new Set(backend.models.filter((m) => backends.has(m.backend)).map((m) => m.id))
  const kinds = BRINGS.flatMap(([kind, label, listed]) => {
    const entries = own.filter((e) => e.kind === kind)
    const names = entries.flatMap((e) => nameOf(e) ?? [])
    return entries.length ? [{ label, count: entries.length, names, ...(!names.length && listed && { listed }) }] : []
  })
  return models.size ? [{ label: '可运行的模型', count: models.size, names: [] }, ...kinds] : kinds
}

/** One plugin's page: where it stands, its settings, what it brings, its programs, and its version and where it is. */
function PluginPage({
  store,
  plugin: p,
  sections,
  update,
  onBack,
}: {
  store: Store
  plugin: PluginInfo
  /** The sections it declares, which hold some of its settings. */
  sections: readonly SectionDef[]
  update: CatalogPlugin | undefined
  onBack(): void
}) {
  const entries = useStore(store, (s) => s.contributions.entries)
  const backend = useStore(store, (s) => s.backend)
  const envs = useStore(store, (s) => s.envs)
  const mark = useFieldMarks(store, p.id)
  const kinds = brought(entries, backend, p.id)
  // A field a section drawn here shows is not shown again under 设置; a turned-off plugin's sections are not drawn.
  const placed = new Set(sections.flatMap((s) => s.fields ?? []))
  const settings = p.settings.filter((s) => !placed.has(s.key))
  // A backend's credentials are filled in on its card in 引擎与平台: a platform's key beside whether the platform takes
  // it, an engine's address and login with its other settings. The page leads there.
  const card = backend.backends.find((b) => b.plugin === p.id)
  const credentials = card ? [] : p.credentials.filter((c) => !placed.has(c.key))
  const elsewhere = card && p.credentials.length > 0
  const why = whyText(p)
  useBackToList(onBack)
  return (
    <div className="plugin-page">
      <header className="plugin-page-head">
        <div className="plugin-page-title">
          <h2>{p.name}</h2>
          <span className="plugin-tags">
            <StatePill p={p} backends={backend.backends} envs={envs} />
            {p.builtIn && <Chip tone="accent">内置</Chip>}
            {p.license && <Chip>{p.license}</Chip>}
          </span>
          {p.description && <p className="plugin-about">{p.description}</p>}
          {why && <small className={troubled(p) ? 'bad' : ''}>{why}</small>}
          {p.detail && <Said text={p.detail} />}
          <PluginActions store={store} plugin={p} />
          {/* Named beside their icons: a tip over a bare icon would cover the description above it. */}
          {(p.homepage || p.repository) && (
            <span className="links plugin-links">
              {p.homepage && (
                <a className="link" href={p.homepage} target="_blank" rel="noreferrer">
                  <Globe />
                  主页
                </a>
              )}
              {p.repository && (
                <a className="link" href={p.repository} target="_blank" rel="noreferrer">
                  <Code />
                  源代码
                </a>
              )}
            </span>
          )}
        </div>
        <span className="plugin-switch">
          启用
          <Switch checked={p.enabled} label={`启用「${p.name}」`} onChange={(on) => act.enablePlugin(store, p, on)} />
        </span>
      </header>
      {sections.map((s) => s.Component && <s.Component key={s.id} store={store} />)}
      {(settings.length + credentials.length > 0 || elsewhere) && (
        <Group title={sections.length ? '其他设置' : '设置'}>
          {settings.map((setting) => (
            <PluginSettingRow key={setting.key} store={store} setting={setting} mark={mark(setting.key)} />
          ))}
          {credentials.map((c) => (
            <CredentialRow key={c.key} c={c} mark={mark(c.key)} />
          ))}
          {elsewhere && (
            <Row label={card.cloud ? '密钥' : '连接'} note={`在「${PLACE_NAMES.engines}」中填写。`}>
              <IconButton label={`打开${PLACE_NAMES.engines}`} onClick={() => jump(store, placeAt('engine', p.id))}>
                <Engine />
              </IconButton>
            </Row>
          )}
        </Group>
      )}
      {kinds.length > 0 && (
        <Group title="提供的内容">
          {kinds.map((k) => (
            <Row
              key={k.label}
              label={k.label}
              detail={
                k.names.length > 0 && (
                  <span className="cap-chips">
                    {k.names.map((name) => (
                      <Chip key={name}>{name}</Chip>
                    ))}
                  </span>
                )
              }
            >
              {k.listed ? (
                <button className="link plugin-count" onClick={() => jump(store, placeAt(k.listed ?? ''))}>
                  查看
                  <CountBadge count={k.count} />
                </button>
              ) : (
                <CountBadge count={k.count} />
              )}
            </Row>
          ))}
        </Group>
      )}
      {p.processes.length > 0 && (
        <Group title="程序">
          {p.processes.map((proc) => (
            <Row key={proc.name} label={proc.name} note={proc.lastError && <span className="bad">{proc.lastError}</span>}>
              <span className="plugin-tags">
                {proc.port !== undefined && <Chip>端口 {proc.port}</Chip>}
                <Status tone={proc.lastError ? 'danger' : PROCESS_TONE[proc.state]}>{PROCESS_STATE[proc.state]}</Status>
              </span>
            </Row>
          ))}
        </Group>
      )}
      <Group title="关于">
        <UpdateRow store={store} plugin={p} update={update} />
        <Row label="标识">
          <span className="ui-mono">{p.id}</span>
        </Row>
        {p.author && <Row label="作者">{p.author}</Row>}
        <Row label="位置" detail={<span className="path">{p.dir}</span>}>
          <Reveal path={p.dir} icon={<FolderOpen />} />
        </Row>
        {!p.builtIn && <Uninstall plugin={p} onRemoved={onBack} />}
      </Group>
    </div>
  )
}

/**
 * 卸载, which cannot be undone: it asks in its row first, saying what goes with the plugin (`PluginManager.remove`).
 * Once it is gone, its page has nothing left to show, so `onRemoved` leads back to the list.
 */
function Uninstall({ plugin: p, onRemoved }: { plugin: PluginInfo; onRemoved(): void }) {
  const [asking, setAsking] = useState(false)
  if (!asking)
    return (
      <Row label="卸载" note="从这台电脑上移除这个插件。">
        <IconButton label={`卸载「${p.name}」`} onClick={() => setAsking(true)}>
          <Trash />
        </IconButton>
      </Row>
    )
  return (
    <Row label="卸载" note="插件的文件夹和它的 Python 运行环境会被删除，无法撤销。">
      <span className="links">
        <button
          className="link bad"
          onClick={() => {
            setAsking(false)
            void api.removePlugin(p.id).then(onRemoved, act.failed)
          }}
        >
          确认卸载
        </button>
        <button className="link quiet-link" onClick={() => setAsking(false)}>
          取消
        </button>
      </span>
    </Row>
  )
}
