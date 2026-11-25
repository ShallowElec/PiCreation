/**
 * Settings: one large card that unfolds out of the star in the corner and folds back into it. The canvas stays behind
 * it, darkened, and takes no input while it is open. Sections on the left in a few titled groups, the chosen one on the
 * right; every change is saved as it is made. Changing section never cuts: the pages crossfade and the highlight in the
 * navigation glides to the chosen item.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import type {
  DownloadInfo,
  DownloadState,
  LibraryItem,
  LibraryState,
  ModelCard,
  ModelEntry,
  ModelFormat,
  ModelKind,
} from '@picreation/plugin-api'
import {
  thumbUrl,
  type AnimationId,
  type ComponentInfo,
  type CredentialInfo,
  type PluginInfo,
  type PluginSetting,
  type Preferences,
  type Settings,
} from '@picreation/kernel/shared/api'
import { shareUrl, type ShareInfo } from '@picreation/kernel/shared/delivery'
import type { NetSettings } from '@picreation/kernel/shared/models'
import * as act from '../actions'
import { api } from '../bridge'
import { Choice } from '../canvas/controls'
import { CancelButton, Heart } from '../icons'
import { canMake, projectCost } from '@picreation/kernel/shared/image'
import { isEnter } from '../keys'
import { MOD, money, needsText, tierName } from '../labels'
import { duration } from '../motion'
import { sparkle, sparkleOutline } from '../sparkle'
import { MODEL_SITES, type Shell } from '../../shared/shell'
import { pickPath, shell } from '../shell'
import { useStore, type Store } from '../store'
import { toast } from '../toast'
import { copyLink, loopback, LOOPBACK_NOTE } from './ExportCard'
import { browsing } from './FileBrowser'

export type Section =
  'general' | 'motion' | 'new' | 'engine' | 'models' | 'downloads' | 'plugins' | 'components' | 'keys' | 'storage' | 'shares' | 'about'

/**
 * The sections by what they are about: how the app behaves, what makes pictures, what extends it, and the app itself.
 * Each has a one-sentence introduction under its title.
 */
const NAV: { title: string; sections: { id: Section; name: string; intro: string }[] }[] = [
  {
    title: '偏好设置',
    sections: [
      { id: 'general', name: '通用', intro: '画布的基本操作方式与图片详情的显示方式。' },
      { id: 'motion', name: '外观与动画', intro: '画布的显示内容，以及界面动画的速度与开关。' },
      { id: 'new', name: '新建图片', intro: '在画布空白处双击新建图片时使用的默认参数。创建后，每张图片可单独修改。' },
      { id: 'keys', name: '快捷键', intro: '画布与图片的常用操作。' },
    ],
  },
  {
    title: '生成',
    sections: [
      { id: 'engine', name: '引擎', intro: '用于生成图片和视频的后端与推理引擎、后端的账户，以及花费与预算。' },
      {
        id: 'models',
        name: '模型',
        intro: '本机的全部模型：应用下载的、导入的，以及与其他工具共用的文件夹中的。相同的文件只列出一次，导入的文件不会被复制。',
      },
      { id: 'downloads', name: '下载', intro: '模型与引擎的下载任务，以及下载使用的网络设置。' },
      {
        id: 'components',
        name: '运行环境',
        intro:
          '插件所需的运行环境由此统一提供：优先使用本机已安装的版本，缺失时才下载。下载内容仅保存在 PiCreation 的数据文件夹中，不修改系统。',
      },
    ],
  },
  {
    title: '扩展',
    sections: [{ id: 'plugins', name: '插件', intro: '为 PiCreation 增加后端、引擎与功能。可从文件夹或压缩包安装，安装后立即加载。' }],
  },
  {
    title: '应用',
    sections: [
      { id: 'storage', name: '存储', intro: '项目文件的存放位置。' },
      { id: 'shares', name: '分享', intro: '当前项目通过只读链接分享的图片：访问次数、每张图收到的喜欢，以及复制或撤销链接。' },
      // In a browser there is no app to update, only the kernel it talks to.
      shell ? { id: 'about', name: '关于与更新', intro: '版本信息与软件更新。' } : { id: 'about', name: '关于', intro: '版本信息。' },
    ],
  },
]

const SECTIONS = NAV.flatMap((g) => g.sections)

const SIZES: [number, number][] = [
  [1024, 1024],
  [1024, 768],
  [768, 1024],
  [1344, 768],
  [768, 1344],
]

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
  section: Section
  onSection(s: Section): void
  onClose(): void
}) {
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
  const [pages, setPages] = useState<{ current: Section; leaving: Section | null }>({ current: section, leaving: null })
  if (pages.current !== section) setPages({ current: section, leaving: duration('unfold', TURN_MS) ? pages.current : null })
  const pageEls = useRef(new Map<Section, HTMLDivElement>())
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
  }, [section])

  return (
    <div className="settings">
      <div ref={scrim} className="settings-scrim" onPointerDown={close} />
      <div ref={card} className="settings-card" role="dialog" aria-label="设置">
        <nav ref={nav} className="settings-nav">
          <h2>设置</h2>
          <span ref={mark} className="settings-nav-mark" aria-hidden="true" />
          {NAV.map((g) => (
            <div key={g.title} className="settings-nav-group" role="group" aria-label={g.title}>
              <h3>{g.title}</h3>
              {g.sections.map((s) => (
                <button key={s.id} aria-current={s.id === section} onClick={() => onSection(s.id)}>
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
                  <Page store={store} section={id} />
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

function Page({ store, section }: { store: Store; section: Section }) {
  const about = SECTIONS.find((s) => s.id === section)
  return (
    <>
      <header className="settings-head">
        <h2>{about?.name}</h2>
        <p>{about?.intro}</p>
      </header>
      {section === 'general' && <General store={store} />}
      {section === 'motion' && <Motion store={store} />}
      {section === 'new' && <NewPictures store={store} />}
      {section === 'engine' && <Engine store={store} />}
      {section === 'models' && <Models store={store} />}
      {section === 'downloads' && <DownloadList store={store} />}
      {section === 'plugins' && <PluginList store={store} />}
      {section === 'components' && <ComponentList store={store} />}
      {section === 'keys' && <Keys />}
      {section === 'storage' && <Storage store={store} />}
      {section === 'shares' && <ShareList />}
      {section === 'about' && <About store={store} />}
    </>
  )
}

/** A titled group of settings or of list items, on one quiet field of tone. */
function Group({ title, note, children }: { title?: string; note?: string | undefined; children: ReactNode }) {
  return (
    <section className="settings-group">
      {title && <h3>{title}</h3>}
      {note && <p>{note}</p>}
      <div className="settings-group-body">{children}</div>
    </section>
  )
}

/**
 * One setting: its name and one sentence on what it does on the left, its control at the right edge. `detail` is a
 * value shown under the sentence, such as a path, that is too long to sit beside the control.
 */
function Row({
  label,
  note,
  detail,
  className,
  children,
}: {
  label: string
  note?: string | undefined
  detail?: ReactNode
  className?: string
  children?: ReactNode
}) {
  return (
    <div className={className ? `pref ${className}` : 'pref'}>
      <div className="pref-label">
        <span>{label}</span>
        {note && <small>{note}</small>}
        {detail && <div className="pref-detail">{detail}</div>}
      </div>
      {children !== undefined && <div className="pref-control">{children}</div>}
    </div>
  )
}

/** A line under the groups: when something was last checked, or why it failed, and the action that checks again. */
function Foot({ text, bad, children }: { text?: string | undefined; bad?: boolean; children: ReactNode }) {
  return (
    <p className="library-foot">
      <span className={bad ? 'bad' : ''}>{text}</span>
      <span className="links">{children}</span>
    </p>
  )
}

/** The preferences, and how to change some of them: the change shows at once and is saved behind it. */
function usePreferences(store: Store): [Preferences, (patch: Partial<Preferences>) => void] {
  const preferences = useStore(store, (s) => s.preferences)
  const save = (patch: Partial<Preferences>) => {
    const next = { ...preferences, ...patch }
    store.set({ preferences: next })
    void api.savePreferences(next).catch(act.failed)
  }
  return [preferences, save]
}

const ON_OFF = [
  { value: 'on', label: '开' },
  { value: 'off', label: '关' },
]

const SHOW_HIDE = [
  { value: 'on', label: '显示' },
  { value: 'off', label: '隐藏' },
]

function General({ store }: { store: Store }) {
  const [preferences, save] = usePreferences(store)
  return (
    <>
      <Group title="画布">
        <Row label="鼠标滚轮行为" note="触控板始终以双指滑动平移、双指捏合缩放；按住右键拖动始终平移画布。">
          <Choice
            value={preferences.wheel}
            options={[
              { value: 'zoom', label: '缩放画布' },
              { value: 'pan', label: '平移画布' },
            ]}
            onChange={(wheel) => save({ wheel: wheel as Preferences['wheel'] })}
          />
        </Row>
        <Row label="小地图" note="在右下角显示整个画布的缩略图，点击或拖动即可定位。">
          <Choice value={preferences.minimap ? 'on' : 'off'} options={SHOW_HIDE} onChange={(v) => save({ minimap: v === 'on' })} />
        </Row>
      </Group>
      <Group title="图片详情">
        <Row label="三维视图" note="开启时，打开图片后镜头倾斜，细节层展开为一叠卡片；关闭时，细节在配方栏下方按层展开。">
          <Choice value={preferences.depthView ? 'on' : 'off'} options={ON_OFF} onChange={(v) => save({ depthView: v === 'on' })} />
        </Row>
      </Group>
    </>
  )
}

const ANIMATIONS: { id: AnimationId; label: string; note: string }[] = [
  { id: 'glide', label: '镜头移动', note: '缩放、定位以及打开或收起图片时，镜头平滑过渡。' },
  { id: 'coast', label: '平移惯性', note: '拖动画布并松开后，画布沿原速度继续滑行一段距离。' },
  { id: 'flight', label: '卡片抽出', note: '在三维视图中，细节卡片从卡片堆中抽出与放回。' },
  { id: 'develop', label: '画面显影', note: '新图片从星点噪声中逐渐显现。' },
  { id: 'unfold', label: '设置面板', note: '设置面板从左下角的星标展开与收起，切换分区时内容平滑过渡。' },
  { id: 'sparkle', label: '星光粒子', note: '界面元素移动时留下的细微光点。' },
]

function Motion({ store }: { store: Store }) {
  const [preferences, save] = usePreferences(store)
  return (
    <>
      <Group title="外观">
        <Row label="星空背景" note="在画布后方显示缓慢闪烁的星空。">
          <Choice value={preferences.sky ? 'on' : 'off'} options={SHOW_HIDE} onChange={(v) => save({ sky: v === 'on' })} />
        </Row>
      </Group>
      <Group title="动画">
        <Row label="动画速度" note="选择“跟随系统”时，若系统设置为减少动态效果，则关闭全部动画。">
          <Choice
            value={preferences.motion}
            options={[
              { value: 'system', label: '跟随系统' },
              { value: 'slow', label: '慢' },
              { value: 'normal', label: '标准' },
              { value: 'fast', label: '快' },
              { value: 'off', label: '关闭' },
            ]}
            onChange={(motion) => save({ motion: motion as Preferences['motion'] })}
          />
        </Row>
      </Group>
      <Group title="动画效果" note="可单独关闭以下任一动画。">
        {ANIMATIONS.map((a) => (
          <Row key={a.id} label={a.label} note={a.note}>
            <Choice
              value={preferences.still.includes(a.id) ? 'off' : 'on'}
              options={ON_OFF}
              onChange={(v) => save({ still: v === 'on' ? preferences.still.filter((x) => x !== a.id) : [...preferences.still, a.id] })}
            />
          </Row>
        ))}
      </Group>
    </>
  )
}

function NewPictures({ store }: { store: Store }) {
  const settings = useStore(store, (s) => s.settings)
  const backend = useStore(store, (s) => s.backend)
  const save = (patch: Partial<Settings>) => {
    const next = { ...settings, ...patch }
    store.set({ settings: next })
    void api.saveSettings(next).catch(act.failed)
  }
  const model = backend.models.find((m) => m.id === settings.model)
  const pictures = backend.models.filter((m) => canMake(backend, m.id, 'image'))
  // One row per backend that offers models, its own first; a cloud backend says so, and what it still needs.
  const groups = backend.backends.flatMap((b) => {
    const models = pictures.filter((m) => m.backend === b.id)
    return models.length ? [{ b, models }] : []
  })
  groups.sort((x, y) => Number(y.b.id === backend.id) - Number(x.b.id === backend.id))
  return (
    <Group title="默认参数">
      {groups.length ? (
        groups.map(({ b, models }) => (
          <Row
            key={b.id}
            className="model-row"
            label={groups.length > 1 ? `模型 · ${b.name}` : '模型'}
            note={groups.length > 1 ? undefined : '新图片使用的生成模型。'}
            detail={
              (b.cloud || b.missing) && (
                <span className="links">
                  {b.cloud && <span className="badge">云端</span>}
                  {b.missing && (
                    <button className="link" onClick={() => store.set({ settingsAt: { section: 'plugins', plugin: b.plugin } })}>
                      {needsText(b.missing)}
                    </button>
                  )}
                </span>
              )
            }
          >
            <Choice
              value={settings.model}
              options={models.map((m) => ({ value: m.id, label: m.name }))}
              onChange={(id) => {
                const tiers = backend.models.find((m) => m.id === id)?.tiers ?? []
                save({
                  model: id,
                  tier: tiers.includes(settings.tier) ? settings.tier : tiers.includes('high') ? 'high' : (tiers[0] ?? ''),
                })
              }}
            />
          </Row>
        ))
      ) : (
        <Row label="模型" note="新图片使用的生成模型。">
          <span className="quiet">暂无可用模型</span>
        </Row>
      )}
      {model && (
        <Row label="质量档位" note="档位越高，画面越精细，耗时也越长。">
          <Choice
            value={settings.tier}
            options={model.tiers.map((t) => ({ value: t, label: tierName(t) }))}
            onChange={(tier) => save({ tier })}
          />
        </Row>
      )}
      <Row label="图片尺寸" note="宽 × 高，单位为像素。">
        <Choice
          value={`${settings.width}x${settings.height}`}
          options={SIZES.map(([w, h]) => ({ value: `${w}x${h}`, label: `${w} × ${h}` }))}
          onChange={(v) => {
            const [width, height] = v.split('x').map(Number)
            if (width && height) save({ width, height })
          }}
        />
      </Row>
      <Row label="每次生成张数" note="每次运行生成的候选图片数量。">
        <Choice
          value={String(settings.count)}
          options={[1, 2, 3, 4].map((n) => ({ value: String(n), label: String(n) }))}
          onChange={(v) => save({ count: Number(v) })}
        />
      </Row>
    </Group>
  )
}

/** Bytes in words: 1.2 GB, 340 MB. */
function bytes(n: number | undefined): string {
  if (n === undefined) return ''
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)} GB`
  if (n >= 1e6) return `${Math.round(n / 1e6)} MB`
  return `${Math.max(1, Math.round(n / 1e3))} KB`
}

const LIBRARY_STATE: Record<LibraryItem['state'], string> = {
  available: '未安装',
  downloading: '下载中',
  installed: '已安装',
  update: '可更新',
  failed: '下载失败',
}

/**
 * One engine build or model file the backend can fetch: what it is, where it stands, and the one thing to do next. A
 * downloaded model is deleted from the model library's list, which holds it.
 */
function LibraryRow({ item }: { item: LibraryItem }) {
  const lib = act.library
  const progress = item.progress
  return (
    <li className={`library-item ${item.state}`}>
      <div className="library-text">
        <span className="library-name">
          {item.name}
          {item.active && <span className="badge on">使用中</span>}
          {item.recommended && !item.active && <span className="badge">推荐</span>}
        </span>
        <small>
          {item.state === 'downloading' && progress
            ? [
                `下载中 ${Math.round(progress.fraction * 100)}%`,
                progress.bytesPerSecond ? `${bytes(progress.bytesPerSecond)}/s` : '',
                progress.etaSeconds !== undefined ? `剩余约 ${Math.ceil(progress.etaSeconds)} 秒` : '',
              ]
                .filter(Boolean)
                .join(' · ')
            : item.state === 'failed'
              ? [LIBRARY_STATE.failed, item.problem].filter(Boolean).join('：')
              : [LIBRARY_STATE[item.state], item.note, bytes(item.size)].filter(Boolean).join(' · ')}
        </small>
        {item.state === 'downloading' && (
          <span className="library-bar">
            <span style={{ width: `${(progress?.fraction ?? 0) * 100}%` }} />
          </span>
        )}
      </div>
      <span className="links">
        {item.state === 'available' && (
          <button className="link" onClick={() => void lib.download(item.id)}>
            下载
          </button>
        )}
        {item.state === 'failed' && (
          <button className="link" onClick={() => void lib.download(item.id)}>
            重试
          </button>
        )}
        {item.state === 'update' && (
          <button className="link" onClick={() => void lib.download(item.id)}>
            更新
          </button>
        )}
        {item.state === 'downloading' && (
          <button className="link" onClick={() => void lib.cancel(item.id)}>
            取消
          </button>
        )}
        {item.kind === 'engine' && (item.state === 'installed' || item.state === 'update') && !item.active && (
          <button className="link" onClick={() => void lib.use(item.id)}>
            使用
          </button>
        )}
        {item.kind === 'engine' && (item.state === 'installed' || item.state === 'update') && (
          <button className="link quiet-link" onClick={() => void lib.remove(item.id)}>
            删除
          </button>
        )}
      </span>
    </li>
  )
}

/** When the list of downloads was refreshed, or why it could not be, with a way to check again. */
function Refreshed({ library }: { library: LibraryState }) {
  return (
    <Foot
      text={library.problem ?? (library.refreshed ? `列表更新于 ${new Date(library.refreshed).toLocaleString()}` : undefined)}
      bad={!!library.problem}
    >
      <button className="link" onClick={() => void act.library.refresh()}>
        检查更新
      </button>
    </Foot>
  )
}

function Engine({ store }: { store: Store }) {
  const backend = useStore(store, (s) => s.backend)
  const [allEngines, setAllEngines] = useState(false)
  const engines = backend.library?.items.filter((i) => i.kind === 'engine') ?? []
  // The builds that matter here: the one suggested for this GPU and any the user has; the rest on request.
  const mine = engines.filter((i) => i.recommended || i.active || i.state !== 'available')
  const shown = allEngines ? engines : mine
  return (
    <>
      <Group title="后端">
        {backend.backends.length > 1 && (
          <Row label="当前后端" note="生成图片时使用的后端。">
            <Choice
              value={backend.id}
              options={backend.backends.map((b) => ({ value: b.id, label: b.name }))}
              onChange={(id) => void api.useBackend(id).catch(act.failed)}
            />
          </Row>
        )}
        <Row label="状态" note={backend.note}>
          <span className={backend.ready ? 'ok' : 'bad'}>{backend.ready ? '可用' : (backend.problem ?? '不可用')}</span>
          {backend.busy && <span className="quiet">{backend.busy}</span>}
        </Row>
      </Group>
      {backend.credentials.length > 0 && (
        <Group title="账户" note="凭据加密保存在本机的数据文件夹中，不写入项目和偏好设置。">
          {backend.credentials.map((c) => (
            <CredentialRow key={c.key} c={c} />
          ))}
          <Balance />
        </Group>
      )}
      <Spend store={store} />
      {engines.length > 0 && (
        <Group title="引擎版本" note="已根据本机显卡推荐合适的版本。安装后将自动检查新版本。">
          <ul className="library">
            {shown.map((item) => (
              <LibraryRow key={item.id} item={item} />
            ))}
          </ul>
          {engines.length > mine.length && (
            <button className="library-more link" onClick={() => setAllEngines(!allEngines)}>
              {allEngines ? '仅显示推荐与已安装的版本' : `显示全部版本（另有 ${engines.length - mine.length} 个）`}
            </button>
          )}
        </Group>
      )}
      {backend.settings.length > 0 && (
        <Group title="引擎设置">
          {backend.settings.map((setting) => (
            <PluginSettingRow key={`${setting.plugin}/${setting.key}`} setting={setting} />
          ))}
        </Group>
      )}
      {backend.library && <Refreshed library={backend.library} />}
    </>
  )
}

const KINDS: { kind: ModelKind; label: string }[] = [
  { kind: 'model', label: '基础模型' },
  { kind: 'video', label: '视频模型' },
  { kind: 'lora', label: 'LoRA' },
  { kind: 'control', label: '构图适配器' },
  { kind: 'text-encoder', label: '文本编码器' },
  { kind: 'vae', label: 'VAE' },
  { kind: 'embedding', label: '文本嵌入' },
  { kind: 'upscaler', label: '放大模型' },
  { kind: 'other', label: '其他' },
]

/** Model families by the library's names for them. */
const FAMILIES: Record<string, string> = {
  sd1: 'SD 1.5',
  sd2: 'SD 2',
  sdxl: 'SDXL',
  sd3: 'SD 3',
  flux: 'Flux',
  'moss-image': 'MOSS-Image',
  wan: 'Wan',
  'hunyuan-video': 'HunyuanVideo',
  ltx: 'LTX-Video',
  clip: 'CLIP',
  t5: 'T5',
}

const FORMATS: Record<ModelFormat, string | null> = { safetensors: null, gguf: 'GGUF', ckpt: 'CKPT', folder: '文件夹' }

const total = (models: ModelEntry[]) => models.reduce((sum, m) => sum + m.size, 0)

/** How many models there are and the disk they take, and how much of it the app downloaded. */
function usage(models: ModelEntry[]): string {
  if (!models.length) return '共 0 个模型'
  const own = total(models.filter((m) => m.downloaded))
  return `共 ${models.length} 个模型，占用 ${bytes(total(models))}${own ? `，其中应用下载 ${bytes(own)}` : ''}`
}

/** The app's model library: every model by kind, the folders it reads, and what the backend offers to download. */
function Models({ store }: { store: Store }) {
  const library = useStore(store, (s) => s.backend.library)
  const offered = library?.items.filter((i) => i.kind !== 'engine') ?? []
  const { models, folders, found, busy } = useStore(store, (s) => s.models)
  const [query, setQuery] = useState('')
  const [kind, setKind] = useState<ModelKind | 'all'>('all')
  const present = KINDS.filter((k) => models.some((m) => m.kind === k.kind))
  const words = query.trim().toLowerCase()
  const shown = models.filter(
    (m) =>
      (kind === 'all' || m.kind === kind) &&
      (!words || [m.card.name, m.path, m.architecture, ...(m.card.triggerWords ?? [])].some((t) => t?.toLowerCase().includes(words))),
  )
  return (
    <>
      {models.length > 0 && (
        <div className="model-filter">
          <input
            type="search"
            placeholder="搜索名称、路径或触发词"
            aria-label="搜索模型"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {present.length > 1 && (
            <Choice
              value={kind}
              options={[{ value: 'all', label: '全部' }, ...present.map((k) => ({ value: k.kind, label: k.label }))]}
              onChange={(v) => setKind(v as ModelKind | 'all')}
            />
          )}
        </div>
      )}
      {models.length === 0 && (
        <Group>
          <Row label="模型库为空" note="下载推荐模型，或导入本机已有的模型文件与文件夹。" />
        </Group>
      )}
      {models.length > 0 && shown.length === 0 && (
        <Group>
          <Row label="没有符合条件的模型" />
        </Group>
      )}
      {KINDS.map(({ kind: k, label }) => {
        const items = shown.filter((m) => m.kind === k)
        return (
          items.length > 0 && (
            <Group key={k} title={`${label} · ${items.length} 个 · ${bytes(total(items))}`}>
              <ul className="library">
                {items.map((m) => (
                  <ModelRow key={m.id} model={m} imported={folders.some((f) => f.path === m.path)} />
                ))}
              </ul>
            </Group>
          )
        )
      })}
      <Group title="模型文件夹" note="导入仅记录位置，不复制文件。其他工具的模型文件夹可直接共用。">
        <ul className="library">
          {folders.map((f) => (
            <li key={f.path} className="library-item">
              <div className="library-text">
                <span className="library-name">
                  {f.own ? <span className="badge on">应用下载</span> : f.tool && <span className="badge">{f.tool}</span>}
                  <span className="path">{f.path}</span>
                </span>
                <small className={f.problem ? 'bad' : ''}>{f.problem ?? (f.count === undefined ? '正在扫描…' : `${f.count} 个模型`)}</small>
              </div>
              <span className="links">
                {shell && (
                  <button className="link quiet-link" onClick={() => void shell?.reveal(f.path).catch(act.failed)}>
                    在文件夹中显示
                  </button>
                )}
                {!f.own && (
                  <button className="link quiet-link" onClick={() => void act.models.forget(f.path)}>
                    移除
                  </button>
                )}
              </span>
            </li>
          ))}
          {found.map((f) => (
            <li key={f.path} className="library-item found-folder">
              <div className="library-text">
                <span className="library-name">
                  <span className="badge">{f.tool}</span>
                  <span className="path">{f.path}</span>
                </span>
                <small>在本机发现，尚未共用</small>
              </div>
              <span className="links">
                <button className="link" onClick={() => void act.models.import([f.path])}>
                  共用
                </button>
              </span>
            </li>
          ))}
        </ul>
        <span className="library-more links">
          <button className="link" onClick={() => void act.models.importPaths('folder')}>
            导入文件夹…
          </button>
          <button className="link" onClick={() => void act.models.importPaths('file')}>
            导入文件…
          </button>
        </span>
      </Group>
      <Group title="模型网站" note="在模型页点击「安装到 PiCreation」，模型即下载到模型库。各网站的登录分开保存。">
        {shell ? (
          <span className="library-more links">
            {MODEL_SITES.map((site) => (
              <button key={site.id} className="link" onClick={() => void shell?.openSite(site.id).catch(act.failed)}>
                打开 {site.name}
              </button>
            ))}
          </span>
        ) : (
          <Row label="仅桌面应用可用" note="模型网站在应用的独立窗口中打开，浏览器中无法嵌入。" />
        )}
      </Group>
      {offered.length > 0 && (
        <Group title="可下载" note="当前后端推荐的模型，下载后加入模型库。">
          <ul className="library">
            {offered.map((item) => (
              <LibraryRow key={item.id} item={item} />
            ))}
          </ul>
        </Group>
      )}
      <Foot text={busy ? '正在扫描模型文件…' : usage(models)}>
        <button className="link" onClick={() => void act.models.rescan(true)}>
          重新扫描
        </button>
      </Foot>
    </>
  )
}

/** One model: what it is, where it is and came from, its card to fill in, and removing it. */
function ModelRow({ model, imported }: { model: ModelEntry; imported: boolean }) {
  const [open, setOpen] = useState(false)
  const [removing, setRemoving] = useState(false)
  const { card, source } = model
  const format = FORMATS[model.format]
  return (
    <li className="library-item model">
      <div className="library-text">
        <span className="library-name">
          {card.name}
          {model.architecture && <span className="badge">{FAMILIES[model.architecture] ?? model.architecture}</span>}
          {format && <span className="badge">{format}</span>}
        </span>
        <small>
          {[
            bytes(model.size),
            model.downloaded ? '应用下载' : (source.tool ?? '已导入'),
            source.site,
            model.copies.length ? `另有 ${model.copies.length} 处相同文件` : '',
            card.triggerWords?.length ? `触发词：${card.triggerWords.join('、')}` : '',
          ]
            .filter(Boolean)
            .join(' · ')}
        </small>
        <span className="path">{model.path}</span>
        {open && <CardFields model={model} />}
      </div>
      <span className="links">
        <button className="link" onClick={() => setOpen(!open)}>
          {open ? '收起' : '资料'}
        </button>
        {shell && (
          <button className="link quiet-link" onClick={() => void shell?.reveal(model.path).catch(act.failed)}>
            在文件夹中显示
          </button>
        )}
        {model.downloaded &&
          (removing ? (
            <button className="link bad" onClick={() => void act.models.remove(model.id)}>
              确认删除
            </button>
          ) : (
            <button className="link quiet-link" onClick={() => setRemoving(true)}>
              删除
            </button>
          ))}
        {!model.downloaded && imported && (
          <button className="link quiet-link" onClick={() => void act.models.forget(model.path)}>
            移除
          </button>
        )}
      </span>
    </li>
  )
}

/** A model's card, each field saved when left; an emptied field goes back to what the library knows. */
function CardFields({ model }: { model: ModelEntry }) {
  const { card, source } = model
  const save = (patch: Partial<ModelCard>) => void act.models.setCard(model.id, patch)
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
    <div className="model-card">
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
        <small>
          推荐设置：
          {Object.entries(card.settings)
            .map(([k, v]) => `${k} ${v}`)
            .join(' · ')}
        </small>
      )}
      <span className="links">
        {source.page && (
          <a className="link" href={source.page} target="_blank" rel="noreferrer">
            {source.site ? `在 ${source.site} 查看` : '来源页面'}
          </a>
        )}
        {card.cover && (
          <a className="link" href={card.cover} target="_blank" rel="noreferrer">
            查看封面
          </a>
        )}
      </span>
    </div>
  )
}

const DOWNLOAD_STATE: Record<DownloadState, string> = {
  queued: '排队中',
  running: '下载中',
  paused: '已暂停',
  done: '已完成',
  failed: '下载失败',
  cancelled: '已取消',
}

/** Seconds in words: 40 秒, 12 分钟, 1.5 小时. */
function remaining(seconds: number): string {
  if (seconds < 90) return `${Math.ceil(seconds)} 秒`
  if (seconds < 5400) return `${Math.round(seconds / 60)} 分钟`
  return `${(seconds / 3600).toFixed(1)} 小时`
}

/** One download: how far it is, how fast, and pausing, resuming or cancelling it. */
function DownloadRow({ d }: { d: DownloadInfo }) {
  const fraction = d.size ? d.bytes / d.size : 0
  const running = d.state === 'running'
  const said =
    d.state === 'failed'
      ? `${DOWNLOAD_STATE.failed}：${d.problem ?? ''}`
      : [
          running ? `${DOWNLOAD_STATE.running} ${Math.round(fraction * 100)}%` : DOWNLOAD_STATE[d.state],
          d.size && d.state !== 'done' ? `${d.bytes ? bytes(d.bytes) : '0'} / ${bytes(d.size)}` : bytes(d.size),
          running && d.bytesPerSecond ? `${bytes(d.bytesPerSecond)}/s` : '',
          running && d.etaSeconds !== undefined ? `剩余约 ${remaining(d.etaSeconds)}` : '',
        ]
          .filter(Boolean)
          .join(' · ')
  return (
    <li className={`library-item download ${d.state}`}>
      <div className="library-text">
        <span className="library-name">{d.name}</span>
        <small>{said}</small>
        {(running || d.state === 'paused') && (
          <span className="library-bar">
            <span style={{ width: `${fraction * 100}%` }} />
          </span>
        )}
      </div>
      <span className="links">
        {(running || d.state === 'queued') && (
          <button className="link" onClick={() => void act.downloads.pause(d.id)}>
            暂停
          </button>
        )}
        {(d.state === 'paused' || d.state === 'failed') && (
          <button className="link" onClick={() => void act.downloads.resume(d.id)}>
            {d.state === 'failed' ? '重试' : '继续'}
          </button>
        )}
        {d.state !== 'done' && d.state !== 'cancelled' && (
          <button className="link quiet-link" onClick={() => void act.downloads.cancel(d.id)}>
            取消
          </button>
        )}
      </span>
    </li>
  )
}

const BANDWIDTHS = [0, 1, 5, 10, 50]

/** The download queue, and how downloads reach the network. */
function DownloadList({ store }: { store: Store }) {
  const { downloads, net } = useStore(store, (s) => s.downloads)
  const save = (patch: Partial<NetSettings>) => void act.downloads.save({ ...net, ...patch })
  const ended = downloads.some((d) => d.state === 'done' || d.state === 'failed' || d.state === 'cancelled')
  return (
    <>
      <Group title="下载队列">
        {downloads.length === 0 ? (
          <Row label="没有下载任务" note="下载的模型与引擎在此排队，可暂停、继续或取消；退出后再次启动时将自动继续。" />
        ) : (
          <ul className="library">
            {downloads.map((d) => (
              <DownloadRow key={d.id} d={d} />
            ))}
          </ul>
        )}
      </Group>
      <Group title="网络">
        <Row label="代理服务器" note="所有下载与联网请求经此代理，支持 HTTP 与 HTTPS 代理；留空则直接连接。">
          <input
            className="pref-input"
            key={net.proxy}
            defaultValue={net.proxy}
            placeholder="http://127.0.0.1:7890"
            aria-label="代理服务器"
            onKeyDown={(e) => isEnter(e) && e.currentTarget.blur()}
            onBlur={(e) => e.currentTarget.value.trim() !== net.proxy && save({ proxy: e.currentTarget.value.trim() })}
          />
        </Row>
        <Row label="带宽限制" note="所有下载共用的最高速度。">
          <Choice
            value={String(net.bandwidth)}
            options={BANDWIDTHS.map((mb) => ({ value: String(mb * 1e6), label: mb ? `${mb} MB/s` : '不限' }))}
            onChange={(v) => save({ bandwidth: Number(v) })}
          />
        </Row>
        <Row label="同时下载" note="同时进行的下载任务数。">
          <Choice
            value={String(net.parallel)}
            options={[1, 2, 3, 4].map((n) => ({ value: String(n), label: String(n) }))}
            onChange={(v) => save({ parallel: Number(v) })}
          />
        </Row>
      </Group>
      <Foot text="下载请求附带的登录凭据仅保存在本机，不写入日志，也不在界面中显示。">
        {ended && (
          <button className="link" onClick={() => void act.downloads.clear()}>
            清除已结束的任务
          </button>
        )}
      </Foot>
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
function PluginList({ store }: { store: Store }) {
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

/** One runtime the app provides: whether this machine has it, the one the app downloaded, or neither, and what to do. */
function ComponentRow({ c }: { c: ComponentInfo }) {
  const progress = c.progress
  const where = [c.version && `v${c.version}`, c.path].filter(Boolean).join(' · ')
  const said =
    c.state === 'downloading' && progress
      ? [`下载中 ${Math.round(progress.fraction * 100)}%`, progress.bytesPerSecond ? `${bytes(progress.bytesPerSecond)}/s` : '']
          .filter(Boolean)
          .join(' · ')
      : c.state === 'system'
        ? `本机已安装 · ${where}`
        : c.state === 'installed'
          ? `已下载 · ${where}`
          : c.state === 'update'
            ? `可更新至 ${c.latest} · ${where}`
            : c.state === 'failed'
              ? `安装失败：${c.problem ?? ''}`
              : c.state === 'unavailable'
                ? `不可用：${c.problem ?? ''}`
                : ['未安装，需要时自动下载', bytes(c.size)].filter(Boolean).join(' · ')
  return (
    <li className={`library-item ${c.state}`}>
      <div className="library-text">
        <span className="library-name">{c.name}</span>
        <small>{c.purpose}</small>
        <small className={c.state === 'failed' ? 'bad' : ''}>{said}</small>
        {c.state === 'downloading' && (
          <span className="library-bar">
            <span style={{ width: `${(progress?.fraction ?? 0) * 100}%` }} />
          </span>
        )}
      </div>
      <span className="links">
        {c.link && c.state === 'unavailable' && (
          <a className="link" href={c.link} target="_blank" rel="noreferrer">
            更新驱动程序
          </a>
        )}
        {(c.state === 'missing' || c.state === 'failed') && (
          <button className="link" onClick={() => void act.components.install(c.id)}>
            {c.state === 'failed' ? '重试' : '下载'}
          </button>
        )}
        {c.state === 'update' && (
          <button className="link" onClick={() => void act.components.install(c.id)}>
            更新
          </button>
        )}
        {(c.state === 'installed' || c.state === 'update') && (
          <button className="link quiet-link" onClick={() => void act.components.remove(c.id)}>
            删除
          </button>
        )}
      </span>
    </li>
  )
}

/** The runtimes plugins share, in two groups: tools for Python, and NVIDIA's CUDA libraries. */
function ComponentList({ store }: { store: Store }) {
  const components = useStore(store, (s) => s.components)
  const groups = [
    { label: 'Python 工具', list: components.filter((c) => c.id === 'uv' || c.id === 'python') },
    { label: 'CUDA 库', list: components.filter((c) => c.id.startsWith('cuda') || c.id.startsWith('cudnn')) },
  ]
  return (
    <>
      {groups.map(
        (g) =>
          g.list.length > 0 && (
            <Group key={g.label} title={g.label}>
              <ul className="library">
                {g.list.map((c) => (
                  <ComponentRow key={c.id} c={c} />
                ))}
              </ul>
            </Group>
          ),
      )}
      <Foot>
        <button className="link" onClick={() => void act.components.check()}>
          重新检查
        </button>
      </Foot>
    </>
  )
}

/**
 * One credential a plugin asks for. Once saved, a secret comes back only as saved, never its value; typing a new one
 * and pressing Enter replaces it.
 */
function CredentialRow({ c }: { c: CredentialInfo }) {
  const [draft, setDraft] = useState(c.value ?? '')
  const save = (value: string) =>
    void api.saveCredential(c.plugin, c.key, value).then(() => c.type === 'secret' && setDraft(''), act.failed)
  const changed = c.type === 'secret' ? draft !== '' : draft !== (c.value ?? '')
  return (
    <Row label={c.title} note={c.description}>
      <span className="credential">
        <input
          type={c.type === 'secret' ? 'password' : 'text'}
          value={draft}
          aria-label={c.title}
          placeholder={c.type === 'secret' && c.saved ? '•••••••• 已保存' : c.optional ? '选填' : '必填'}
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => setDraft(e.currentTarget.value)}
          onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && changed && save(draft)}
        />
        {changed ? (
          <button className="link" onClick={() => save(draft)}>
            保存
          </button>
        ) : (
          c.saved && (
            <button
              className="link quiet-link"
              onClick={() => {
                setDraft('')
                save('')
              }}
            >
              清除
            </button>
          )
        )}
      </span>
    </Row>
  )
}

/** What is left on the account of the backend in use, asked for on request since it costs the provider a call. */
function Balance() {
  const [said, setSaid] = useState<string | null>(null)
  return (
    <Row label="账户余额">
      <span className="links">
        {said && <span>{said}</span>}
        <button className="link" onClick={() => void api.balance().then((b) => setSaid(b ? money(b) : '该后端不提供余额查询'), act.failed)}>
          查询
        </button>
      </span>
    </Row>
  )
}

/**
 * What the current project has spent, and the budget a run that would go past asks first against. Amounts are kept
 * per currency: there are no exchange rates to add them up by.
 */
function Spend({ store }: { store: Store }) {
  const [preferences, save] = usePreferences(store)
  const spent = projectCost(useStore(store, (s) => s.doc))
  const prices = useStore(store, (s) => s.backend.models).flatMap((m) => m.prices ?? [])
  const { budget } = preferences
  const [currency, setCurrency] = useState(budget?.currency ?? spent[0]?.currency ?? 'CNY')
  const currencies = [...new Set(['CNY', 'USD', ...spent.map((c) => c.currency), ...prices.map((p) => p.currency), currency])]
  return (
    <Group title="费用" note="每次生成时记录花费；不同币种分别累计，不做换算。">
      <Row label="本项目已花费">
        <span>{spent.length ? spent.map(money).join(' + ') : '暂无'}</span>
      </Row>
      <Row
        label="项目预算"
        note="生成前，若预计花费会使本项目超出预算，先提醒。只计入同币种的花费；编辑步骤（局部重绘、扩图、放大）的花费不记录，也不计入。留空则不提醒。"
      >
        <input
          className="pref-input budget"
          key={String(budget?.amount)}
          defaultValue={budget?.amount ?? ''}
          inputMode="decimal"
          placeholder="不限"
          aria-label="预算金额"
          onKeyDown={(e) => isEnter(e) && e.currentTarget.blur()}
          onBlur={(e) => {
            // A Chinese input method types full-width digits and full stops.
            const text = e.currentTarget.value
              .trim()
              .replace(/[０-９]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0xfee0))
              .replace(/[。．]/g, '.')
            const amount = Number(text)
            if (!text) save({ budget: null })
            else if (Number.isFinite(amount) && amount > 0) save({ budget: { amount, currency } })
            else e.currentTarget.value = String(budget?.amount ?? '')
          }}
        />
        <Choice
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

function PluginSettingRow({ setting }: { setting: PluginSetting }) {
  const save = (value: unknown) => void api.savePluginSetting(setting.plugin, setting.key, value).catch(act.failed)
  const pick = (kind: 'file' | 'folder') => pickPath(kind, setting.title).catch((e: unknown) => (act.failed(e), null))
  if (setting.type === 'file') {
    const path = typeof setting.value === 'string' ? setting.value : ''
    return (
      <Row label={setting.title} note={setting.description} detail={<span className="path">{path || '自动查找'}</span>}>
        <span className="links">
          <button className="link" onClick={() => void pick('file').then((p) => p && save(p))}>
            选择…
          </button>
          {path && (
            <button className="link quiet-link" onClick={() => save('')}>
              清除
            </button>
          )}
        </span>
      </Row>
    )
  }
  if (setting.type === 'choice') {
    return (
      <Row label={setting.title} note={setting.description}>
        <Choice
          value={typeof setting.value === 'string' ? setting.value : ''}
          options={(setting.options ?? []).map((o) => ({ value: o.value, label: o.title }))}
          onChange={save}
        />
      </Row>
    )
  }
  const folders = Array.isArray(setting.value) ? (setting.value as string[]) : []
  return (
    <Row
      label={setting.title}
      note={setting.description}
      detail={
        folders.length > 0 &&
        folders.map((folder) => (
          <span key={folder} className="path-row">
            <span className="path">{folder}</span>
            <button className="link quiet-link" onClick={() => save(folders.filter((f) => f !== folder))}>
              移除
            </button>
          </span>
        ))
      }
    >
      <button className="link" onClick={() => void pick('folder').then((p) => p && !folders.includes(p) && save([...folders, p]))}>
        添加文件夹…
      </button>
    </Row>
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

function Keys() {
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

function Storage({ store }: { store: Store }) {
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
function ShareList() {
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

function About({ store }: { store: Store }) {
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
