import { useCallback, useEffect, useState, type ReactNode } from 'react'
import type { CatalogPlugin, PluginCatalogInfo, PluginInfo, PluginProcess, Plugins } from '@picreation/kernel/shared/api'
import type { CapabilityLine } from '@picreation/plugin-api'
import * as act from '../../actions'
import { RepairLink } from '../../agent/Receipt'
import { api } from '../../bridge'
import { Choice } from '../../canvas/controls'
import { Coin, Download, Folder, Globe, IconButton, Log, Plugin, Settings, Sheet } from '../../icons'
import { placeAt } from '../../places/places'
import { shell } from '../../shell'
import { useStore, type Store } from '../../store'
import { toast } from '../../toast'
import { Chip, Stat, Status, type Tone } from '../../ui/labels'
import { CredentialRow, PluginSettingRow } from './pluginFields'
import { bytes, Foot, Group, Row } from './primitives'

/** What each state of a plugin is called, as its settings and the cards of what it provides say. */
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

const PROCESS_STATE: Record<PluginProcess['state'], string> = {
  idle: '未启动',
  starting: '启动中',
  ready: '运行中',
  backoff: '等待重启',
  exited: '已退出',
}

/** The states in which a plugin runs nothing, or not as it should, which its row marks. */
const BAD = new Set<PluginInfo['state']>(['failed', 'crashed', 'struck', 'needs-consent', 'blocked'])

/**
 * Where an installed plugin stands, as its row says it: a provider an agent wrote that needs repair says what the
 * platform said last. Why it does not run as it should is the row's next line.
 */
function stateText(p: Pick<PluginInfo, 'state' | 'restartIn' | 'repair'>): string {
  if (p.repair) return `需要修复：${p.repair.errors.at(-1) ?? ''}`
  if (p.state === 'crashed' && p.restartIn !== undefined) return `已崩溃，${Math.ceil(p.restartIn / 1000)} 秒后重启`
  return PLUGIN_STATE[p.state]
}

const PROCESS_TONE: Record<PluginProcess['state'], Tone> = {
  idle: 'neutral',
  starting: 'info',
  ready: 'ok',
  backoff: 'warn',
  exited: 'neutral',
}

/** A program a plugin runs, as its row lists it: what it is, where it stands, its port, and why it last went down. */
function ProcessLine({ p }: { p: PluginProcess }) {
  return (
    <>
      <span className="library-name">
        <small>{p.name}</small>
        <Status tone={p.lastError ? 'danger' : PROCESS_TONE[p.state]}>{PROCESS_STATE[p.state]}</Status>
        {p.port !== undefined && <Chip>端口 {p.port}</Chip>}
      </span>
      {p.lastError && <small className="bad">{p.lastError}</small>}
    </>
  )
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

const CAPABILITY_ICON: Record<CapabilityLine['key'], () => ReactNode> = {
  net: Globe,
  process: Log,
  fs: Folder,
  project: Sheet,
  spend: Coin,
  env: Settings,
  ui: Plugin,
}

/** What a plugin declares it reaches, an icon each, with its line and the plugin's reason on hover. */
function Capabilities({ lines }: { lines: CapabilityLine[] }) {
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

/** The catalog as the kernel has it, asked again whenever the plugins change, since what is installed decides what it offers. */
function useCatalog(plugins: Plugins): PluginCatalogInfo | null {
  const [catalog, setCatalog] = useState<PluginCatalogInfo | null>(null)
  useEffect(() => {
    let current = true
    void api.pluginCatalog().then((c) => current && setCatalog(c), act.failed)
    return () => {
      current = false
    }
  }, [plugins])
  return catalog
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
 * Each plugin on this machine: what it is and reaches, whether it runs and the programs it runs, its settings, where it
 * lives and the update the catalog offers for it; then the plugins the catalog offers that are not installed.
 */
export function PluginList({ store }: { store: Store }) {
  const info = useStore(store, (s) => s.plugins)
  const { plugins, problems, allowsUnlisted } = info
  const installing = useStore(store, (s) => s.installing)
  const catalog = useCatalog(info)
  const { updates, installable } = catalogRows(catalog ?? { plugins: [] })
  // Opened to fill in a plugin's credentials, from a model it offers: its settings show unfolded, in view.
  const wanted = useStore(store, (s) => s.place.plugin ?? null)
  const [open, setOpen] = useState<string | null>(wanted)
  // A backend's credentials are filled in on its card in 引擎与平台: a platform's key beside whether the platform takes
  // it, an engine's address and login with its other settings.
  const backends = useStore(store, (s) => s.backend.backends)
  const backendOf = (p: PluginInfo) => backends.find((b) => b.plugin === p.id)
  const unfolded = useCallback((el: HTMLLIElement | null) => el?.scrollIntoView({ block: 'nearest' }), [])
  const install = (kind: 'folder' | 'archive') =>
    void act.installPlugin(kind).then((name) => name && toast(`已安装「${name}」`), act.failed)
  return (
    <>
      <Group title="已安装的插件" note="代码插件只能访问它声明的文件夹和网络，以及应用交给它的文件；它启动的引擎子进程不受此限制。">
        <ul className="library">
          {plugins.map((p) => {
            const update = updates.get(p.id)
            const backend = backendOf(p)
            const credentials = backend ? [] : p.credentials
            return (
              <li key={p.id} ref={p.id === wanted ? unfolded : undefined} className={`library-item plugin${p.enabled ? '' : ' off'}`}>
                <div className="plugin-head">
                  <div className="library-text">
                    <span className="library-name">
                      {p.name}
                      <Chip>{p.builtIn ? '内置' : `v${p.version}`}</Chip>
                      {p.update && <Status tone="info">新版本 v{p.update} 等待确认</Status>}
                      <Capabilities lines={p.capabilities} />
                    </span>
                    <small className={p.repair || BAD.has(p.state) ? 'bad' : ''}>{stateText(p)}</small>
                    {p.reason && !p.repair && <small className={BAD.has(p.state) ? 'bad' : ''}>{p.reason}</small>}
                    <span className="library-facts">
                      <Stat label={p.builtIn ? '版本' : '标识'} mono>
                        {p.builtIn ? `v${p.version}` : p.id}
                      </Stat>
                      {p.license && <Stat label="许可证">{p.license}</Stat>}
                    </span>
                    {p.processes.map((proc) => (
                      <ProcessLine key={proc.name} p={proc} />
                    ))}
                    {update && update.added.length > 0 && (
                      <small className="caps-added">{`v${update.version} 新增权限：${update.added.map((a) => a.text).join('；')}`}</small>
                    )}
                    <span className="links">
                      {(p.state === 'needs-consent' || p.update) && <Consent plugin={p} />}
                      {/* Beside a repair waiting too: another proposal takes its place, as after the person said no. */}
                      {p.repair && <RepairLink store={store} plugin={{ ...p, repair: p.repair }} />}
                      {update &&
                        (installing.has(p.id) ? (
                          <span className="quiet">正在更新…</span>
                        ) : (
                          <button className="link" onClick={() => void act.updateFromCatalog(store, update)}>
                            {`更新到 v${update.version}`}
                          </button>
                        ))}
                      {credentials.length < p.credentials.length && (
                        <button className="link" onClick={() => store.set({ place: placeAt('engine', p.id) })}>
                          {backend?.cloud ? '密钥' : '连接'}
                        </button>
                      )}
                      {p.settings.length + credentials.length > 0 && (
                        <button className="link" onClick={() => setOpen(open === p.id ? null : p.id)}>
                          {open === p.id ? '收起设置' : `设置（${p.settings.length + credentials.length}）`}
                        </button>
                      )}
                      {shell && (
                        <button className="link quiet-link" onClick={() => void shell?.reveal(p.dir).catch(act.failed)}>
                          在文件夹中显示
                        </button>
                      )}
                      {!p.builtIn && (
                        <button className="link quiet-link" onClick={() => void api.removePlugin(p.id).catch(act.failed)}>
                          卸载
                        </button>
                      )}
                    </span>
                  </div>
                  <Choice
                    value={p.enabled ? 'on' : 'off'}
                    options={[
                      { value: 'on', label: '启用' },
                      { value: 'off', label: '停用' },
                    ]}
                    onChange={(v) => void api.enablePlugin(p.id, v === 'on').catch(act.failed)}
                  />
                </div>
                {open === p.id && (
                  <div className="plugin-settings">
                    {p.settings.map((setting) => (
                      <PluginSettingRow key={setting.key} store={store} setting={setting} />
                    ))}
                    {credentials.map((c) => (
                      <CredentialRow key={c.key} c={c} />
                    ))}
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      </Group>
      {catalog && (
        <Group
          title="可安装的插件"
          note={catalog.generated ? `来自插件目录，目录更新于 ${new Date(catalog.generated).toLocaleString()}。` : undefined}
        >
          {installable.length === 0 ? (
            <Row
              label={catalog.generated ? '插件目录中的插件都已安装' : '还没有读到插件目录'}
              note={catalog.generated ? undefined : '联网后会自动读取。'}
            />
          ) : (
            <ul className="library">
              {installable.map((e) => (
                <li key={e.id} className="library-item plugin">
                  <div className="plugin-head">
                    <div className="library-text">
                      <span className="library-name">
                        {e.name}
                        <Chip>{`v${e.version}`}</Chip>
                        <Capabilities lines={e.capabilities} />
                      </span>
                      {e.blocked ? (
                        <small className="bad">已封禁：{e.blocked}</small>
                      ) : (
                        <span className="library-facts">
                          <Stat label="标识" mono>
                            {e.id}
                          </Stat>
                          {e.license && <Stat label="许可证">{e.license}</Stat>}
                          {e.size !== undefined && (
                            <Stat label="大小" mono>
                              {bytes(e.size)}
                            </Stat>
                          )}
                        </span>
                      )}
                    </div>
                    {!e.blocked &&
                      (installing.has(e.id) ? (
                        <span className="quiet">正在安装…</span>
                      ) : (
                        <IconButton small label="安装" onClick={() => void act.installFromCatalog(store, e.id)}>
                          <Download />
                        </IconButton>
                      ))}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Group>
      )}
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
