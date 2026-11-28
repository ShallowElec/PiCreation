/**
 * The 插件 place: the plugins on this machine and the ones the catalog offers, a tab each, and a page of its own for each
 * plugin and for 外部 Agent, which heads the installed list. A plugin's page says where it stands, what it reaches, its
 * settings with the sections it declares, what it brings, the programs it runs, and its version.
 */
import { useEffect, useState, type ReactNode } from 'react'
import type { CatalogPlugin, Contribution, PluginCatalogInfo, PluginInfo, PluginProcess, Plugins } from '@picreation/kernel/shared/api'
import type { CapabilityLine, Kind } from '@picreation/plugin-api'
import * as act from '../../actions'
import { RepairLink } from '../../agent/Receipt'
import { api } from '../../bridge'
import {
  Back,
  Coin,
  Download,
  Engine,
  Folder,
  FolderOpen,
  Globe,
  IconButton,
  Log,
  People,
  Plugin,
  Settings,
  Sheet,
  Trash,
} from '../../icons'
import { PLACE_NAMES, placeAt, type Where } from '../../places/places'
import { Slide } from '../../places/Slide'
import { shell } from '../../shell'
import { useStore, type State, type Store } from '../../store'
import { toast } from '../../toast'
import { Switch, Tabs } from '../../ui/inputs'
import { Chip, CountBadge, Stat, Status, type Tone } from '../../ui/labels'
import { CredentialRow, PluginSettingRow, useFieldMarks } from './pluginFields'
import { bytes, Foot, Group, Row } from './primitives'
import type { SectionDef } from './sections'

/** What each state of a plugin is called, as its page and the cards of what it provides say. */
export const PLUGIN_STATE: Record<PluginInfo['state'], string> = {
  starting: '启动中',
  active: '运行中',
  failed: '启动失败',
  crashed: '插件进程崩溃，正在重启',
  struck: '已停用：插件进程多次崩溃',
  off: '已停用',
  idle: '无需运行',
  'needs-consent': '需要确认后才能运行',
  blocked: '已被插件目录封禁',
}

const STATE_TONE: Record<PluginInfo['state'], Tone> = {
  starting: 'info',
  active: 'ok',
  failed: 'danger',
  crashed: 'warn',
  struck: 'danger',
  off: 'neutral',
  idle: 'neutral',
  'needs-consent': 'warn',
  blocked: 'danger',
}

const PROCESS_STATE: Record<PluginProcess['state'], string> = {
  idle: '未启动',
  starting: '启动中',
  ready: '运行中',
  backoff: '等待重启',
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
const BAD = new Set<PluginInfo['state']>(['failed', 'crashed', 'struck', 'needs-consent', 'blocked'])

const troubled = (p: PluginInfo) => p.repair !== undefined || BAD.has(p.state)

/** Where an installed plugin stands, as its state pill says it. */
function stateText(p: Pick<PluginInfo, 'state' | 'restartIn' | 'repair'>): string {
  if (p.repair) return '需要修复'
  if (p.state === 'crashed' && p.restartIn !== undefined) return `已崩溃，${Math.ceil(p.restartIn / 1000)} 秒后重启`
  return PLUGIN_STATE[p.state]
}

/** Why it does not run as it should, under its state: for a provider an agent wrote, what the platform said last. */
const whyText = (p: PluginInfo): string | undefined => (p.repair ? p.repair.errors.at(-1) : p.reason)

const CAPABILITY_ICON: Record<CapabilityLine['key'], () => ReactNode> = {
  net: Globe,
  process: Log,
  fs: Folder,
  project: Sheet,
  spend: Coin,
  env: Settings,
  ui: Plugin,
}

/** What a plugin declares it reaches, in a list row: an icon each, with its line and the plugin's reason on hover. */
function CapabilityIcons({ lines }: { lines: CapabilityLine[] }) {
  if (!lines.length) return null
  return (
    <span className="caps">
      {lines.map((line) => {
        const tip = `${line.text}（${line.reason}）`
        const Icon = CAPABILITY_ICON[line.key]
        return (
          <span key={line.key} className="cap" role="img" aria-label={tip} data-tip={tip}>
            <Icon />
          </span>
        )
      })}
    </span>
  )
}

/** What a plugin declares it reaches, where there is room: a chip each saying what, with the plugin's reason on hover. */
function CapabilityChips({ lines }: { lines: CapabilityLine[] }) {
  return (
    <span className="cap-chips">
      {lines.map((line) => {
        const Icon = CAPABILITY_ICON[line.key]
        return (
          <span key={line.key} className="cap-chip" data-tip={line.reason}>
            <Chip icon={<Icon />}>{line.text}</Chip>
          </span>
        )
      })}
    </span>
  )
}

/**
 * The catalog as the kernel has it, asked again whenever the plugins change, since what is installed decides what it
 * offers, and when asked to retry; why it could not be read, while it could not.
 */
function useCatalog(plugins: Plugins): { catalog: PluginCatalogInfo | null; failed: string | null; retry(): void } {
  const [read, setRead] = useState<{ catalog: PluginCatalogInfo | null; failed: string | null }>({ catalog: null, failed: null })
  const [asked, setAsked] = useState(0)
  useEffect(() => {
    let current = true
    api.pluginCatalog().then(
      (catalog) => current && setRead({ catalog, failed: null }),
      (error: unknown) => current && setRead((r) => ({ ...r, failed: act.reason(error) })),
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

/**
 * How the user allows a plugin that waits for consent, or a new version waiting for it: a native dialog the shell
 * opens, or, in a browser, which no page may let grant it, the command to run where the kernel runs.
 */
export function Consent({ plugin }: { plugin: Pick<PluginInfo, 'id' | 'name' | 'update'> }) {
  if (!shell) return <span className="path">在运行内核的电脑上执行 picreation-kernel plugins consent --data &lt;dir&gt; {plugin.id}</span>
  return (
    <button className="link" onClick={() => void act.allowPlugin(plugin)}>
      {plugin.update ? '确认更新…' : '需要确认…'}
    </button>
  )
}

/**
 * What can be done about where a plugin stands, beside its state: allow it or the version waiting for consent, or have
 * the agent repair it.
 */
function PluginActions({ store, plugin: p }: { store: Store; plugin: PluginInfo }) {
  if (p.state !== 'needs-consent' && !p.update && !p.repair) return null
  return (
    <span className="links">
      {(p.state === 'needs-consent' || p.update) && <Consent plugin={p} />}
      {/* Beside a repair waiting too: another proposal takes its place, as after the person said no. */}
      {p.repair && <RepairLink store={store} plugin={{ ...p, repair: p.repair }} />}
    </span>
  )
}

/**
 * The catalog's update for a plugin, with what it asks to reach beyond what was allowed, which the person reads before
 * taking it, so it is offered on the plugin's page.
 */
function UpdateRow({ store, plugin: p, update }: { store: Store; plugin: PluginInfo; update: CatalogPlugin | undefined }) {
  const installing = useStore(store, (s) => s.installing.has(p.id))
  return (
    <Row
      label="版本"
      note={p.update ? `新版本 v${p.update} 等待确认。` : update ? `插件目录有新版本 v${update.version}。` : undefined}
      detail={
        update &&
        update.added.length > 0 && (
          <small className="caps-added">{`v${update.version} 新增权限：${update.added.map((a) => a.text).join('；')}`}</small>
        )
      }
    >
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

const enable = (p: PluginInfo, on: boolean) => void api.enablePlugin(p.id, on).catch(act.failed)

/**
 * The 插件 place, at `where`: a plugin's page when it names a plugin or a section one declares, the 外部 Agent page, or
 * the tabs, 已安装 and 插件目录, each with its count. `sections` are the place's, as the page's token may see them.
 */
export function PluginsPlace({ store, where, sections }: { store: Store; where: Where; sections: readonly SectionDef[] }) {
  const info = useStore(store, (s) => s.plugins)
  const read = useCatalog(info)
  const { updates, installable } = catalogRows(read.catalog ?? { plugins: [] })
  if (!sections.some((s) => s.id === 'plugins')) return null
  const at = sections.find((s) => s.id === where.section)
  const wanted = info.plugins.find((p) => p.id === (where.plugin ?? at?.plugin))
  const agents = sections.find((s) => s.id === 'external-agents')
  const back = () => store.set({ place: placeAt('plugins') })
  const view = wanted ? `plugin:${wanted.id}` : at?.id === 'external-agents' ? at.id : 'list'
  const tab = at?.id === 'catalog' ? 'catalog' : 'plugins'
  const draw = (view: string) => {
    if (view === 'list')
      return (
        <div className="plugins-place">
          <Tabs
            label="插件"
            value={tab}
            onChange={(section) => store.set({ place: placeAt(section) })}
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
          {/* The tabs stay put while the one chosen comes in from below or above, by its place beside the other. */}
          <Slide view={tab} spot={(t) => ({ depth: 0, order: t === 'catalog' ? 1 : 0 })} jump={!!where.setting}>
            {(t) => (
              <div role="tabpanel" aria-label={t === 'catalog' ? '插件目录' : '已安装'}>
                {t === 'catalog' ? (
                  <CatalogTab store={store} read={read} installable={installable} />
                ) : (
                  <InstalledTab store={store} info={info} updates={updates} {...(agents && { agents })} />
                )}
              </div>
            )}
          </Slide>
        </div>
      )
    if (view === agents?.id)
      return (
        agents.Component && (
          <div className="plugin-page">
            <BackLink onClick={back} />
            <header className="settings-head">
              <h2>{agents.name}</h2>
              <p>{agents.intro}</p>
            </header>
            <agents.Component store={store} />
          </div>
        )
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
  // A plugin's page and 外部 Agent's lie a step in from the lists: they come in from the side and go back out that way.
  return (
    <Slide view={view} spot={(v) => ({ depth: v === 'list' ? 0 : 1, order: 0 })} jump={!!where.setting}>
      {draw}
    </Slide>
  )
}

const BackLink = ({ onClick }: { onClick(): void }) => (
  <button className="link place-up" onClick={onClick}>
    <Back />
    全部插件
  </button>
)

/**
 * 已安装: 外部 Agent first, then each plugin on this machine, a row each that opens its page, with its state and its
 * switch; the folders that look like plugins but cannot be read; and, for a kernel that allows it, installing from a
 * folder or an archive.
 */
function InstalledTab({
  store,
  info,
  updates,
  agents,
}: {
  store: Store
  info: Plugins
  updates: Map<string, CatalogPlugin>
  agents?: SectionDef
}) {
  const { plugins, problems, allowsUnlisted } = info
  const open = (where: Where) => store.set({ place: where })
  const install = (kind: 'folder' | 'archive') =>
    void act.installPlugin(kind).then((name) => name && toast(`已安装「${name}」`), act.failed)
  return (
    <>
      <Group>
        <ul className="library">
          {agents && (
            <li className="library-item plugin">
              <button className="plugin-open" aria-label={agents.name} onClick={() => open(placeAt(agents.id))}>
                <span className="library-name">
                  <People />
                  {agents.name}
                </span>
                <small>{agents.intro}</small>
              </button>
            </li>
          )}
          {plugins.map((p) => {
            const why = whyText(p)
            const update = updates.get(p.id)
            return (
              <li key={p.id} className={`library-item plugin${p.enabled ? '' : ' off'}`}>
                <button className="plugin-open" aria-label={p.name} onClick={() => open(placeAt('plugins', p.id))}>
                  <span className="library-name">
                    {p.name}
                    <Chip>{p.builtIn ? '内置' : `v${p.version}`}</Chip>
                    <CapabilityIcons lines={p.capabilities} />
                  </span>
                  {why && <small className={troubled(p) ? 'bad' : ''}>{why}</small>}
                </button>
                <span className="plugin-tags">
                  {update && <Chip tone="info">{`可更新到 v${update.version}`}</Chip>}
                  <PluginActions store={store} plugin={p} />
                  <Status tone={p.repair ? 'danger' : STATE_TONE[p.state]}>{stateText(p)}</Status>
                </span>
                <Switch checked={p.enabled} label={`启用「${p.name}」`} onChange={(on) => enable(p, on)} />
              </li>
            )
          })}
        </ul>
      </Group>
      {problems.length > 0 && (
        <Group title="无法加载的插件" note="以下文件夹的结构类似插件，但无法读取其清单。">
          <ul className="library">
            {problems.map((p) => (
              <li key={p.dir} className="library-item failed">
                <div className="library-text">
                  <span className="path">{p.dir}</span>
                  <small>{p.reason}</small>
                </div>
              </li>
            ))}
          </ul>
        </Group>
      )}
      {/* Only a kernel started to install from elsewhere does, so the page cannot open installs to any folder. */}
      {allowsUnlisted && (
        <Foot text="未经插件目录审查">
          <button className="link" onClick={() => install('folder')}>
            从文件夹安装…
          </button>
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
          <Row label="没能读取插件目录" note={failed}>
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
        <Row label="还没有读到插件目录" note="联网后会自动读取。">
          {again}
        </Row>
      </Group>
    )
  return (
    <Group note={`目录更新于 ${new Date(catalog.generated).toLocaleString()}。`}>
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
                {e.blocked ? (
                  <small className="bad">已封禁：{e.blocked}</small>
                ) : (
                  <>
                    {e.capabilities.length > 0 && <CapabilityChips lines={e.capabilities} />}
                    <span className="library-facts">
                      <Stat label="标识" mono>
                        {e.id}
                      </Stat>
                      {e.license && <Stat label="许可证">{e.license}</Stat>}
                      <Stat label="大小" mono>
                        {bytes(e.size)}
                      </Stat>
                    </span>
                  </>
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
const BRINGS: [Kind, string][] = [
  ['backends', '引擎'],
  ['modelFamilies', '模型系列'],
  ['editSteps', '编辑步骤'],
  ['sites', '模型网站'],
  ['agentTools', 'Agent 工具'],
  ['agentProviders', 'Agent 提供方'],
  ['components', '运行环境'],
  ['pythonEnvs', 'Python 环境'],
  ['mirrors', '镜像'],
  ['importers', '导入格式'],
  ['exporters', '导出格式'],
  ['toolFolders', '共用的模型文件夹'],
  ['nodeTypes', '画布节点'],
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
): { label: string; count: number; names: string[] }[] {
  const own = entries.filter((e) => e.plugin === plugin)
  const backends = new Set(backend.backends.filter((b) => b.plugin === plugin).map((b) => b.id))
  const models = new Set(backend.models.filter((m) => backends.has(m.backend)).map((m) => m.id))
  const kinds = BRINGS.flatMap(([kind, label]) => {
    const entries = own.filter((e) => e.kind === kind)
    return entries.length ? [{ label, count: entries.length, names: entries.flatMap((e) => nameOf(e) ?? []) }] : []
  })
  return models.size ? [{ label: '能跑的模型', count: models.size, names: [] }, ...kinds] : kinds
}

/** One plugin's page: where it stands, what it reaches, its settings, what it brings, its programs and its version. */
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
  return (
    <div className="plugin-page">
      <BackLink onClick={onBack} />
      <header className="plugin-page-head">
        <div className="plugin-page-title">
          <h2>{p.name}</h2>
          <span className="plugin-tags">
            <Status tone={p.repair ? 'danger' : STATE_TONE[p.state]}>{stateText(p)}</Status>
            <Chip>{`v${p.version}`}</Chip>
            {p.builtIn && <Chip tone="accent">内置</Chip>}
            {p.license && <Chip>{p.license}</Chip>}
          </span>
          {why && <small className={troubled(p) ? 'bad' : ''}>{why}</small>}
          <PluginActions store={store} plugin={p} />
        </div>
        <span className="plugin-switch">
          启用
          <Switch checked={p.enabled} label={`启用「${p.name}」`} onChange={(on) => enable(p, on)} />
        </span>
      </header>
      <Group title="能力" note="代码插件只能访问它声明的文件夹和网络，以及应用交给它的文件；它启动的引擎子进程不受此限制。">
        <div className="plugin-part">
          {p.capabilities.length ? <CapabilityChips lines={p.capabilities} /> : <span className="quiet">不访问网络、文件和项目。</span>}
        </div>
      </Group>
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
            <Row label={card.cloud ? '密钥' : '连接'} note={`在${PLACE_NAMES.engines}中它的卡片上填写。`}>
              <IconButton label={`打开${PLACE_NAMES.engines}`} onClick={() => store.set({ place: placeAt('engine', p.id) })}>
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
              <CountBadge count={k.count} />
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
      <Group title="版本">
        <UpdateRow store={store} plugin={p} update={update} />
        <Row label="标识">
          <span className="ui-mono">{p.id}</span>
        </Row>
        <Row label="位置" detail={<span className="path">{p.dir}</span>}>
          {shell && (
            <IconButton label="在文件夹中显示" onClick={() => void shell?.reveal(p.dir).catch(act.failed)}>
              <FolderOpen />
            </IconButton>
          )}
        </Row>
        {!p.builtIn && (
          <Row label="卸载" note="从这台电脑上移除这个插件。">
            <IconButton label={`卸载「${p.name}」`} onClick={() => void api.removePlugin(p.id).catch(act.failed)}>
              <Trash />
            </IconButton>
          </Row>
        )}
      </Group>
    </div>
  )
}
