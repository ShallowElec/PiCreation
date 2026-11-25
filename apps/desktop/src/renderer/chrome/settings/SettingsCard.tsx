/**
 * Settings: one large card that unfolds out of the star in the corner and folds back into it. The canvas stays behind
 * it, darkened, and takes no input while it is open. Sections on the left in a few titled groups, the chosen one on the
 * right; every change is saved as it is made. Changing section never cuts: the pages crossfade and the highlight in the
 * navigation glides to the chosen item.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { thumbUrl, type PluginInfo, type Preferences } from '@picreation/kernel/shared/api'
import { shareUrl, type ShareInfo } from '@picreation/kernel/shared/delivery'
import * as act from '../../actions'
import { api } from '../../bridge'
import { Choice } from '../../canvas/controls'
import { CancelButton, Heart } from '../../icons'
import { MOD } from '../../labels'
import { duration } from '../../motion'
import { sparkle, sparkleOutline } from '../../sparkle'
import type { Shell } from '../../../shared/shell'
import { shell } from '../../shell'
import { useStore, type Store } from '../../store'
import { toast } from '../../toast'
import { copyLink, loopback, LOOPBACK_NOTE } from '../ExportCard'
import { browsing } from '../FileBrowser'
import { CredentialRow, PluginSettingRow } from './pluginFields'
import { Foot, Group, ON_OFF, Row, usePreferences } from './primitives'
import { GROUPS, SECTIONS, sectionOf } from './sections'

const UNFOLD = { duration: 300, easing: 'cubic-bezier(.22,.8,.24,1)' }
/** How long, in ms, one page takes to give way to the next, and the highlight to glide to it. */
const TURN_MS = 240

type Box = { x: number; y: number; w: number; h: number }
const boxOf = (el: Element): Box => {
  const r = el.getBoundingClientRect()
  return { x: r.x, y: r.y, w: r.width, h: r.height }
}

export function SettingsCard({
  store,
  section,
  onSection,
  onClose,
}: {
  store: Store
  /** An id from SECTIONS; an unknown one opens the first section. */
  section: string
  onSection(id: string): void
  onClose(): void
}) {
  const current = sectionOf(section).id
  const card = useRef<HTMLDivElement>(null)
  const scrim = useRef<HTMLDivElement>(null)
  const [closing, setClosing] = useState(false)
  /** The unfolding, card and scrim; folding plays these same animations backwards, from wherever they are. */
  const motion = useRef<Animation[]>([])
  const shedding = useRef(0)

  // While the card unfolds or folds, its outline sheds a faint trace of starlight, a speck or two a frame.
  const shed = (animation: Animation) => {
    cancelAnimationFrame(shedding.current)
    const frame = () => {
      const el = card.current
      if (!el || animation.playState !== 'running') return
      sparkleOutline(boxOf(el), Math.random() < 0.3 ? 2 : 1)
      shedding.current = requestAnimationFrame(frame)
    }
    shedding.current = requestAnimationFrame(frame)
  }
  useEffect(() => () => cancelAnimationFrame(shedding.current), [])

  // It unfolds once, when it opens: from the star (nearly no size, at the corner) to its place.
  useLayoutEffect(() => {
    const el = card.current
    if (!el) return
    const box = el.getBoundingClientRect()
    const star = { x: 46, y: innerHeight - 42 }
    const folded = {
      transform: `translate(${star.x - box.x - box.width / 2}px, ${star.y - box.y - box.height / 2}px) scale(0.05)`,
      opacity: 0,
    }
    const options = { ...UNFOLD, duration: duration('unfold', UNFOLD.duration), fill: 'both' as const }
    const unfolding = el.animate([folded, { transform: 'none', opacity: 1 }], options)
    motion.current = [unfolding, ...(scrim.current ? [scrim.current.animate([{ opacity: 0 }, { opacity: 1 }], options)] : [])]
    shed(unfolding)
  }, [])

  const close = () => {
    if (closing) return
    setClosing(true)
    const [folding] = motion.current
    if (!folding) return onClose()
    for (const a of motion.current) a.reverse()
    folding.onfinish = onClose
    shed(folding)
  }

  // While open, the card owns the keyboard: Escape folds it, and nothing reaches the canvas.
  useEffect(() => {
    document.documentElement.dataset['modal'] = 'settings'
    const key = (e: KeyboardEvent) => {
      // The file browser, opened from here, takes Escape for itself.
      if (e.key === 'Escape' && !browsing()) {
        e.stopPropagation()
        close()
      }
    }
    window.addEventListener('keydown', key, true)
    return () => {
      delete document.documentElement.dataset['modal']
      window.removeEventListener('keydown', key, true)
    }
  })

  // The page being left stays a moment while it fades; its scroll position stays with it.
  const [pages, setPages] = useState<{ current: string; leaving: string | null }>({ current, leaving: null })
  if (pages.current !== current) setPages({ current, leaving: duration('unfold', TURN_MS) ? pages.current : null })
  const pageEls = useRef(new Map<string, HTMLDivElement>())
  const turned = useRef(false)
  useLayoutEffect(() => {
    if (!turned.current) {
      turned.current = true
      return
    }
    const ms = duration('unfold', TURN_MS)
    const entering = pageEls.current.get(pages.current)
    const leaving = pages.leaving && pageEls.current.get(pages.leaving)
    if (!entering || !ms) return
    for (const a of entering.getAnimations()) a.cancel()
    // Fade through rather than across: two pages of text on top of each other read as a jumble, so the old one is
    // nearly gone before the new one rises in.
    entering.animate(
      [
        { opacity: 0, transform: 'translateY(14px)' },
        { opacity: 1, transform: 'none' },
      ],
      { duration: ms, delay: leaving ? ms * 0.3 : 0, easing: UNFOLD.easing, fill: 'backwards' },
    )
    const title = entering.querySelector('h2')
    if (title) {
      const t = boxOf(title)
      for (let i = 0; i < 2; i++) sparkle(t.x + Math.random() * t.w, t.y + t.h * 0.55, { spread: 5, vy: -10 })
    }
    if (leaving) {
      const gone = pages.leaving
      const fading = leaving.animate([{ opacity: 1 }, { opacity: 0, transform: 'translateY(-6px)' }], {
        duration: ms * 0.4,
        easing: 'cubic-bezier(.4,0,1,1)',
        fill: 'forwards',
      })
      fading.onfinish = () => setPages((p) => (p.leaving === gone ? { ...p, leaving: null } : p))
    }
  }, [pages])

  // The highlight behind the chosen item glides to it rather than jumping.
  const nav = useRef<HTMLElement>(null)
  const mark = useRef<HTMLSpanElement>(null)
  const marked = useRef<number | null>(null)
  useLayoutEffect(() => {
    const button = nav.current?.querySelector<HTMLElement>('button[aria-current="true"]')
    const m = mark.current
    if (!button || !m) return
    const to = button.offsetTop
    m.style.height = `${button.offsetHeight}px`
    m.style.transform = `translateY(${to}px)`
    const from = marked.current
    marked.current = to
    if (from !== null && from !== to) {
      m.animate([{ transform: `translateY(${from}px)` }, { transform: `translateY(${to}px)` }], {
        duration: duration('unfold', TURN_MS + 40),
        easing: UNFOLD.easing,
      })
    }
  }, [current])

  return (
    <div className="settings">
      <div ref={scrim} className="settings-scrim" onPointerDown={close} />
      <div ref={card} className="settings-card" role="dialog" aria-label="设置">
        <nav ref={nav} className="settings-nav">
          <h2>设置</h2>
          <span ref={mark} className="settings-nav-mark" aria-hidden="true" />
          {GROUPS.map((g) => (
            <div key={g} className="settings-nav-group" role="group" aria-label={g}>
              <h3>{g}</h3>
              {SECTIONS.filter((s) => s.group === g).map((s) => (
                <button key={s.id} aria-current={s.id === current} onClick={() => onSection(s.id)}>
                  {s.name}
                </button>
              ))}
            </div>
          ))}
        </nav>
        <div className="settings-body">
          {[pages.current, pages.leaving].map(
            (id) =>
              id && (
                <div
                  key={id}
                  ref={(el) => {
                    if (el) pageEls.current.set(id, el)
                    else pageEls.current.delete(id)
                  }}
                  className={`settings-page${id === pages.current ? '' : ' leaving'}`}
                  inert={id !== pages.current}
                >
                  <Page store={store} id={id} />
                </div>
              ),
          )}
        </div>
        <span className="settings-close">
          <CancelButton label="关闭 Esc" onClick={close} />
        </span>
      </div>
    </div>
  )
}

function Page({ store, id }: { store: Store; id: string }) {
  const { name, intro, Component } = sectionOf(id)
  return (
    <>
      <header className="settings-head">
        <h2>{name}</h2>
        <p>{intro}</p>
      </header>
      <Component store={store} />
    </>
  )
}

const PLUGIN_STATE: Record<PluginInfo['state'], string> = {
  starting: '启动中',
  active: '运行中',
  failed: '启动失败',
  struck: '已停用：插件进程多次崩溃',
  off: '已停用',
  idle: '无需运行',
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
      <Group title="已安装的插件">
        <ul className="library">
          {plugins.map((p) => (
            <li key={p.id} ref={p.id === wanted ? unfolded : undefined} className={`library-item plugin${p.enabled ? '' : ' off'}`}>
              <div className="plugin-head">
                <div className="library-text">
                  <span className="library-name">
                    {p.name}
                    <span className="badge">{p.builtIn ? '内置' : `v${p.version}`}</span>
                  </span>
                  <small className={p.state === 'failed' || p.state === 'struck' ? 'bad' : ''}>
                    {[PLUGIN_STATE[p.state], p.reason, p.builtIn ? `v${p.version}` : p.id].filter(Boolean).join(' · ')}
                  </small>
                  <span className="links">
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

/** Shortcuts by where they act; alternatives for one action are separated by ' / '. */
const KEYS: { title: string; keys: [string, string][] }[] = [
  {
    title: '画布',
    keys: [
      ['新建图片', '双击空白处'],
      ['平移画布', '右键或中键拖动 / 空格 + 拖动 / 双指滑动'],
      ['缩放画布', '鼠标滚轮 / 双指捏合'],
      ['显示全部', '⇧1'],
      ['显示所选', '⇧2'],
      ['缩放至 100%', `${MOD}0`],
    ],
  },
  {
    title: '图片',
    keys: [
      ['连接或派生图片', '从图片右侧的连接点拖出'],
      ['编辑图片', '双击图片'],
      ['生成所选图片', `${MOD}Enter`],
      ['生成变体', `${MOD}D`],
      ['喜欢所选图片', 'L'],
      ['只看喜欢的图片', '⇧L'],
      ['并排对比所选图片', 'C'],
      ['导出所选图片', `${MOD}E`],
      ['复制所选图片（同时作为图片放入剪贴板）', `${MOD}C`],
      ['粘贴图片、图片链接或文字', `${MOD}V`],
      ['将图片拖出到其他应用', 'Alt / ⌥ + 拖动图片'],
      ['删除所选图片或连线', 'Delete'],
      ['撤销', `${MOD}Z`],
      ['重做', `${MOD}⇧Z`],
      ['退出或取消选择', 'Esc'],
    ],
  },
  {
    title: '细节层',
    keys: [
      ['打开细节层', 'Enter / 图片下方的细节按钮'],
      ['切换细节层', '滚轮 / ↑ ↓ / 1–5'],
    ],
  },
]

export function Keys() {
  return (
    <>
      {KEYS.map((g) => (
        <Group key={g.title} title={g.title}>
          {g.keys.map(([action, keys]) => (
            <Row key={action} label={action}>
              <span className="keycaps">
                {keys.split(' / ').map((k) => (
                  <kbd key={k}>{k}</kbd>
                ))}
              </span>
            </Row>
          ))}
        </Group>
      ))}
    </>
  )
}

export function Storage({ store }: { store: Store }) {
  const app = useStore(store, (s) => s.app)
  const project = useStore(store, (s) => s.project)
  return (
    <Group title="项目">
      <Row label="新项目位置" note="更改后，已有项目保留在原位置。" detail={<span className="path">{app.projects}</span>}>
        <button
          className="link"
          onClick={() => void act.moveProjects().then((dir) => dir && store.set({ app: { ...app, projects: dir } }), act.failed)}
        >
          更改…
        </button>
      </Row>
      <Row
        label="当前项目"
        note="项目即此文件夹，包含 project.json 与 assets/ 中的图片。"
        detail={<span className="path">{project.dir}</span>}
      >
        {shell && (
          <button className="link" onClick={() => void shell?.reveal(project.dir).catch(act.failed)}>
            在文件夹中显示
          </button>
        )}
      </Row>
    </Group>
  )
}

/** The open project's share links, newest first, with what viewers did with them; they change as viewers like. */
export function ShareList() {
  const [shares, setShares] = useState<ShareInfo[] | null>(null)
  const [revoking, setRevoking] = useState<string | null>(null)
  useEffect(() => {
    const stop = api.on('shares', setShares)
    void api.listShares().then(setShares, act.failed)
    return stop
  }, [])
  if (!shares) return null
  return (
    <>
      <Group title="分享链接" note={loopback ? LOOPBACK_NOTE : undefined}>
        {shares.length === 0 ? (
          <Row label="尚未分享" note="在画布上选中图片，点击选择栏中的「分享」即可创建只读链接。" />
        ) : (
          <ul className="library">
            {shares.map((s) => {
              const likes = s.pictures.reduce((n, p) => n + p.likes.length, 0)
              return (
                <li key={s.id} className="library-item share">
                  <div className="library-text">
                    <span className="library-name">
                      {s.title}
                      <span className="badge">{s.pictures.length} 张</span>
                    </span>
                    <small>{`创建于 ${new Date(s.created).toLocaleString()} · 访问 ${s.views} 次 · 喜欢 ${likes} 次`}</small>
                    <span className="share-pictures">
                      {s.pictures.map((p, i) => {
                        const names = p.likes.flatMap((l) => (l.name ? [l.name] : []))
                        const anonymous = p.likes.length - names.length
                        const who = [...names, ...(anonymous ? [`${anonymous} 位未署名的访客`] : [])].join('、')
                        return (
                          <span
                            key={i}
                            className="share-picture"
                            data-tip={p.likes.length ? `${p.name}：${who} 喜欢` : `${p.name}：暂无喜欢`}
                          >
                            <img src={thumbUrl(p.asset)} alt={p.name} />
                            {p.likes.length > 0 && (
                              <span className="share-likes">
                                <Heart filled />
                                {p.likes.length}
                              </span>
                            )}
                          </span>
                        )
                      })}
                    </span>
                  </div>
                  <span className="links">
                    <button className="link" onClick={() => void copyLink(shareUrl(location.origin, s))}>
                      复制链接
                    </button>
                    {revoking === s.id ? (
                      <button className="link bad" onClick={() => void api.revokeShare(s.id).catch(act.failed)}>
                        确认撤销
                      </button>
                    ) : (
                      <button className="link quiet-link" onClick={() => setRevoking(s.id)}>
                        撤销
                      </button>
                    )}
                  </span>
                </li>
              )
            })}
          </ul>
        )}
      </Group>
      <Foot text="撤销后链接立即失效，访客无法再打开；项目中的图片不受影响。">{null}</Foot>
    </>
  )
}

export function About({ store }: { store: Store }) {
  const app = useStore(store, (s) => s.app)
  const updates = useStore(store, (s) => s.updates)
  const [preferences, save] = usePreferences(store)
  return (
    <>
      <Group title="应用">
        <Row label={app.name} note={shell && `Electron ${shell.versions.electron} · Chromium ${shell.versions.chromium}`}>
          <span>版本 {app.version}</span>
        </Row>
      </Group>
      {shell && (
        <Group title="软件更新">
          <Row
            label="更新状态"
            note={
              updates.state === 'unsupported'
                ? '从源代码运行时不支持自动更新。'
                : '更新在后台下载；下载完成后可随时重新启动以安装，否则将在下次退出时安装。'
            }
          >
            <UpdateStatus store={store} shell={shell} />
          </Row>
          {updates.state !== 'unsupported' && (
            <>
              <Row label="更新通道" note="每日构建版每晚由最新代码生成，可提前获得新功能，但可能不稳定。">
                <Choice
                  value={preferences.updateChannel}
                  options={[
                    { value: 'stable', label: '稳定版' },
                    { value: 'nightly', label: '每日构建版' },
                  ]}
                  onChange={(channel) => save({ updateChannel: channel as Preferences['updateChannel'] })}
                />
              </Row>
              <Row label="自动检查更新" note="启动时及每隔数小时检查一次。">
                <Choice value={preferences.autoUpdate ? 'on' : 'off'} options={ON_OFF} onChange={(v) => save({ autoUpdate: v === 'on' })} />
              </Row>
            </>
          )}
        </Group>
      )}
    </>
  )
}

/** Where updating stands, and the one thing to do about it. The shell does the updating; a browser has none. */
function UpdateStatus({ store, shell }: { store: Store; shell: Shell }) {
  const updates = useStore(store, (s) => s.updates)
  const check = (
    <button className="link" onClick={() => void shell.checkUpdates().catch(act.failed)}>
      检查更新
    </button>
  )
  switch (updates.state) {
    case 'unsupported':
      return <span className="quiet">不可用</span>
    case 'idle':
      return check
    case 'checking':
      return <span className="quiet">正在检查…</span>
    case 'latest':
      return (
        <>
          <span className="quiet">已是最新</span>
          {check}
        </>
      )
    case 'downloading':
      return (
        <span>
          下载中 {updates.version} · {Math.round(updates.percent)}%
        </span>
      )
    case 'ready':
      return (
        <>
          <span>{updates.version} 已下载</span>
          <button className="link" onClick={() => void shell.installUpdate().catch(act.failed)}>
            重新启动并更新
          </button>
        </>
      )
    case 'error':
      return (
        <>
          <span className="bad">检查失败：{updates.message}</span>
          {check}
        </>
      )
  }
}
