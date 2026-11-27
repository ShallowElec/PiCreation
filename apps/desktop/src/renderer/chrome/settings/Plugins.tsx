import { useCallback, useState } from 'react'
import type { PluginInfo } from '@picreation/kernel/shared/api'
import * as act from '../../actions'
import { api } from '../../bridge'
import { Choice } from '../../canvas/controls'
import { shell } from '../../shell'
import { useStore, type Store } from '../../store'
import { toast } from '../../toast'
import { CredentialRow, PluginSettingRow } from './pluginFields'
import { Foot, Group } from './primitives'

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

/**
 * How the user allows a plugin that waits for consent: a native dialog the shell opens, or, in a browser, which no
 * page may let grant it, the command to run where the kernel runs.
 */
export function Consent({ plugin }: { plugin: Pick<PluginInfo, 'id' | 'name'> }) {
  if (!shell) return <span className="path">在运行内核的电脑上执行 picreation-kernel plugins consent --data &lt;dir&gt; {plugin.id}</span>
  return (
    <button className="link" onClick={() => void act.allowPlugin(plugin)}>
      需要确认…
    </button>
  )
}

/** Each plugin on this machine: what it is, whether it runs, its settings, and where it lives. */
export function PluginList({ store }: { store: Store }) {
  const { plugins, problems } = useStore(store, (s) => s.plugins)
  // Opened to fill in a plugin's credentials, from a model it offers: its settings show unfolded, in view.
  const wanted = useStore(store, (s) => s.settingsAt?.plugin ?? null)
  const [open, setOpen] = useState<string | null>(wanted)
  const unfolded = useCallback((el: HTMLLIElement | null) => el?.scrollIntoView({ block: 'nearest' }), [])
  const install = (kind: 'folder' | 'archive') =>
    void act.installPlugin(kind).then((name) => name && toast(`已安装「${name}」`), act.failed)
  return (
    <>
      <Group title="已安装的插件" note="代码插件只能访问它声明的文件夹和网络，以及应用交给它的文件；它启动的引擎子进程不受此限制。">
        <ul className="library">
          {plugins.map((p) => (
            <li key={p.id} ref={p.id === wanted ? unfolded : undefined} className={`library-item plugin${p.enabled ? '' : ' off'}`}>
              <div className="plugin-head">
                <div className="library-text">
                  <span className="library-name">
                    {p.name}
                    <span className="badge">{p.builtIn ? '内置' : `v${p.version}`}</span>
                  </span>
                  <small className={['failed', 'struck', 'needs-consent', 'blocked'].includes(p.state) ? 'bad' : ''}>
                    {[PLUGIN_STATE[p.state], p.reason, p.builtIn ? `v${p.version}` : p.id].filter(Boolean).join(' · ')}
                  </small>
                  <span className="links">
                    {p.state === 'needs-consent' && <Consent plugin={p} />}
                    {p.settings.length + p.credentials.length > 0 && (
                      <button className="link" onClick={() => setOpen(open === p.id ? null : p.id)}>
                        {open === p.id ? '收起设置' : `设置（${p.settings.length + p.credentials.length}）`}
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
                    <PluginSettingRow key={setting.key} setting={setting} />
                  ))}
                  {p.credentials.map((c) => (
                    <CredentialRow key={c.key} c={c} />
                  ))}
                </div>
              )}
            </li>
          ))}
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
      <Foot>
        <button className="link" onClick={() => install('folder')}>
          从文件夹安装…
        </button>
        <button className="link" onClick={() => install('archive')}>
          从压缩包安装…
        </button>
      </Foot>
    </>
  )
}
