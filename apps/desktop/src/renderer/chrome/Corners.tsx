/**
 * Everything that is not the canvas folds into one star in the bottom-left corner. A click unfolds a row of icons out
 * of it, and only another click on the star folds them back: the project, undo and redo, zoom, the queue, models,
 * downloads while there are any, the log and settings; each opens a small panel above the row. What must never be missed stays visible folded: the way back out of depth,
 * and a mark on the star while pictures are being made or have failed.
 */
import { motion } from '@picreation/starry'
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type MouseEvent, type ReactNode } from 'react'
import { projectCost, readImage, sumCosts } from '@picreation/kernel/shared/image'
import { api } from '../bridge'
import * as act from '../actions'
import { fit, toWorld, zoomAt } from '../canvas/camera'
import { bounds, nodeRect } from '../canvas/geometry'
import { useView, type View } from '../canvas/view'
import { shell } from '../shell'
import * as icon from '../icons'
import { isEnter } from '../keys'
import { costText, MOD, money } from '../labels'
import { useStore, type Store } from '../store'
import { useToasts } from '../toast'
import { DeliveryHost, openDelivery } from './ExportCard'
import { LogPanel } from './LogPanel'
import { SettingsCard } from './settings/SettingsCard'

type Panel = 'project' | 'queue' | 'zoom' | 'logs'

export function Corners({ store, view }: { store: Store; view: View }) {
  const [unfolded, setUnfolded] = useState(false)
  const [panel, setPanel] = useState<Panel | null>(null)
  const runs = useStore(store, (s) => s.runs)
  const onlyLiked = useStore(store, (s) => s.onlyLiked)
  const history = useStore(store, (s) => s.history)
  const zoom = useView(view, (v) => Math.round(v.camera.z * 100))
  const open = useView(view, (v) => v.open !== null)
  const doc = useStore(store, (s) => s.doc)
  // Runs of pictures that are gone are not shown anywhere, so they are not counted either.
  const shown = [...runs.values()].filter((r) => doc.nodes[r.node])
  const active = shown.filter((r) => r.state !== 'failed').length
  const failed = shown.filter((r) => r.state === 'failed').length
  const toggle = (p: Panel) => setPanel((current) => (current === p ? null : p))
  const [card, setCard] = useState<string | null>(null)
  const backend = useStore(store, (s) => s.backend)
  const openCard = (section: string) => {
    setPanel(null)
    setCard(section)
  }
  const close = () => setPanel(null)
  const settingsAt = useStore(store, (s) => s.settingsAt)
  useEffect(() => {
    if (!settingsAt) return
    setPanel(null)
    setCard(settingsAt.section)
  }, [settingsAt])

  const updates = useStore(store, (s) => s.updates)
  const unseenLogs = useStore(store, (s) => s.unseenLogs)
  const downloads = useStore(store, (s) => s.downloads.downloads)
  const downloading = downloads.filter((d) => d.state === 'queued' || d.state === 'running').length
  const stalled = downloads.some((d) => d.state === 'failed')
  const items: {
    key: string
    label: string
    icon: ReactNode
    onClick(e: MouseEvent<HTMLButtonElement>): void
    on?: boolean
    disabled?: boolean
    mark?: string
  }[] = [
    { key: 'project', label: '项目', icon: <icon.Folder />, onClick: () => toggle('project'), on: panel === 'project' },
    {
      key: 'undo',
      label: history.undo ? `撤销「${history.undo}」 ${MOD}Z` : '没有可撤销的',
      icon: <icon.Undo />,
      onClick: () => void act.undo(),
      disabled: !history.undo,
    },
    {
      key: 'redo',
      label: history.redo ? `重做「${history.redo}」 ${MOD}⇧Z` : '没有可重做的',
      icon: <icon.Redo />,
      onClick: () => void act.redo(),
      disabled: !history.redo,
    },
    { key: 'zoom', label: `缩放 ${zoom}%`, icon: <icon.Zoom />, onClick: () => toggle('zoom'), on: panel === 'zoom' },
    {
      key: 'liked',
      label: onlyLiked ? '显示全部图片 ⇧L' : '只看喜欢的图片 ⇧L',
      icon: <icon.Heart filled={onlyLiked} />,
      onClick: () => store.set({ onlyLiked: !onlyLiked }),
      on: onlyLiked,
    },
    {
      key: 'queue',
      label: active ? `队列 · ${active} 张在做` : failed ? `队列 · ${failed} 张失败` : '队列',
      icon: <icon.Queue />,
      onClick: () => toggle('queue'),
      on: panel === 'queue',
      mark: active ? String(active) : failed ? '!' : undefined,
    },
    {
      key: 'import-recipes',
      label: '导入配方',
      icon: <icon.Import />,
      onClick: () => {
        const middle = toWorld(view.camera, { x: view.viewport.w / 2, y: view.viewport.h / 2 })
        void act.importRecipeFile(store, middle).catch(act.failed)
      },
    },
    {
      key: 'export-liked',
      label: '导出全部喜欢的图',
      // The export arrow, not a second heart: the heart in this row is the liked-only view.
      icon: <icon.Export />,
      onClick: (e) => openDelivery(store, 'export', 'liked', e.currentTarget),
    },
    {
      key: 'models',
      label: backend.ready ? '引擎与模型' : `引擎与模型 · ${backend.problem ?? '不可用'}`,
      icon: <icon.Models />,
      // Without an engine nothing runs, so that is where it opens until one is in use.
      onClick: () => openCard(backend.library?.items.some((i) => i.kind === 'engine' && i.active) === false ? 'engine' : 'models'),
      on: card === 'models' || card === 'engine',
      ...(backend.ready ? {} : { mark: '!' }),
    },
    ...(downloads.length
      ? [
          {
            key: 'downloads',
            label: downloading ? `下载 · ${downloading} 项进行中` : stalled ? '下载 · 有任务失败' : '下载',
            icon: <icon.Download />,
            onClick: () => openCard('downloads'),
            on: card === 'downloads',
            ...(downloading ? { mark: String(downloading) } : stalled ? { mark: '!' } : {}),
          },
        ]
      : []),
    {
      key: 'logs',
      label: unseenLogs ? `引擎日志 · ${unseenLogs} 条新的提示或错误` : '引擎日志',
      icon: <icon.Log />,
      onClick: () => toggle('logs'),
      on: panel === 'logs',
      ...(unseenLogs ? { mark: unseenLogs > 99 ? '99+' : String(unseenLogs) } : {}),
    },
    {
      key: 'settings',
      label: '设置',
      icon: <icon.Settings />,
      onClick: () => openCard('general'),
      on: card !== null && card !== 'models' && card !== 'engine' && card !== 'downloads',
    },
  ]
  // A downloaded update waits at the front of the row, and the star carries a mark until it is installed.
  if (updates.state === 'ready' && shell) {
    items.unshift({
      key: 'update',
      label: `重启并更新到 ${updates.version}`,
      icon: <icon.Again />,
      onClick: () => void shell?.installUpdate().catch(act.failed),
      mark: '新',
    })
  }

  return (
    <>
      <div className="corner">
        <button
          className={`star${unfolded ? ' unfolded' : ''}${failed ? ' bad' : active ? ' busy' : ''}${updates.state === 'ready' ? ' marked' : ''}`}
          aria-expanded={unfolded}
          aria-label="菜单"
          data-tip={unfolded ? undefined : '菜单'}
          onClick={() => {
            setUnfolded(!unfolded)
            setPanel(null)
          }}
        >
          <icon.Star size={22} />
        </button>
        {open && (
          <button className="icon-button" aria-label="回到画布" data-tip="回到画布 Esc" onClick={() => view.closeDepth()}>
            <icon.Back />
          </button>
        )}
        <div className={`unfold${unfolded ? ' shown' : ''}`} aria-hidden={!unfolded}>
          {items.map((item, i) => (
            <button
              key={item.key}
              className={`icon-button${item.on ? ' on' : ''}`}
              style={{ '--i': i } as CSSProperties}
              aria-label={item.label}
              data-tip={item.label}
              aria-expanded={item.on}
              disabled={item.disabled}
              tabIndex={unfolded ? undefined : -1}
              onClick={item.onClick}
            >
              {item.icon}
              {item.mark && <span className="mark">{item.mark}</span>}
            </button>
          ))}
        </div>
        {panel === 'project' && <ProjectMenu store={store} close={close} />}
        {panel === 'queue' && <QueuePanel store={store} view={view} close={close} />}
        {panel === 'zoom' && <ZoomMenu store={store} view={view} close={close} />}
        {panel === 'logs' && (
          <Flyout close={close} size="log">
            <LogPanel store={store} />
          </Flyout>
        )}
      </div>
      {card && (
        <SettingsCard
          store={store}
          section={card}
          onSection={setCard}
          onClose={() => {
            setCard(null)
            store.set({ settingsAt: null })
          }}
        />
      )}
      <DeliveryHost store={store} />
      <Toasts />
    </>
  )
}

/** A panel that unfolds above the row of icons and folds away on Escape or a click elsewhere. */
function Flyout({ close, children, size }: { close: () => void; children: ReactNode; size?: 'wide' | 'log' }) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const spec = motion.flyout
    ref.current?.animate(
      [
        { ...spec.closed, opacity: 0 },
        { opacity: 1, transform: 'none', clipPath: 'inset(0 0 0 0 round 12px)' },
      ],
      spec.enter,
    )
  }, [])
  useEffect(() => {
    const outside = (e: PointerEvent) => {
      const corner = ref.current?.parentElement
      if (corner && !corner.contains(e.target as Node)) close()
    }
    const key = (e: KeyboardEvent) => e.key === 'Escape' && close()
    window.addEventListener('pointerdown', outside, true)
    window.addEventListener('keydown', key)
    return () => {
      window.removeEventListener('pointerdown', outside, true)
      window.removeEventListener('keydown', key)
    }
  }, [close])
  return (
    <div ref={ref} className={`flyout${size ? ` ${size}` : ''}`}>
      {children}
    </div>
  )
}

function Item({ children, hint, onClick, disabled }: { children: ReactNode; hint?: string; onClick: () => void; disabled?: boolean }) {
  return (
    <button className="item" onClick={onClick} disabled={disabled}>
      <span>{children}</span>
      {hint && <kbd>{hint}</kbd>}
    </button>
  )
}

function ProjectMenu({ store, close }: { store: Store; close: () => void }) {
  const project = useStore(store, (s) => s.project)
  const [renaming, setRenaming] = useState(false)
  const failed = act.failed
  return (
    <Flyout close={close}>
      <h3>{project.name}</h3>
      {renaming ? (
        <input
          className="rename"
          autoFocus
          defaultValue={project.name}
          onKeyDown={(e) => {
            if (isEnter(e)) e.currentTarget.blur()
          }}
          onBlur={(e) => {
            const name = e.currentTarget.value.trim()
            setRenaming(false)
            if (name && name !== project.name) void api.renameProject(name).then(() => store.set({ project: { ...project, name } }), failed)
          }}
        />
      ) : (
        <Item onClick={() => setRenaming(true)}>重命名</Item>
      )}
      <Item onClick={() => void api.newProject().catch(failed)}>新建项目</Item>
      <Item onClick={() => void act.openProject().then(close, failed)}>打开项目…</Item>
      {shell && <Item onClick={() => void shell?.reveal(project.dir).then(close, failed)}>在文件夹中显示</Item>}
      <p className="quiet path">{project.dir}</p>
    </Flyout>
  )
}

function QueuePanel({ store, view, close }: { store: Store; view: View; close: () => void }) {
  const runs = useStore(store, (s) => s.runs)
  const doc = useStore(store, (s) => s.doc)
  const list = [...runs.values()].filter((r) => doc.nodes[r.node])
  const spent = projectCost(doc)
  const coming = sumCosts(list.flatMap((r) => (r.state !== 'failed' && r.cost ? [r.cost] : [])))
  const totals = [
    coming.length ? `进行中合计约 ${coming.map(money).join(' + ')}` : '',
    spent.length ? `本项目已花费 ${spent.map(money).join(' + ')}` : '',
  ]
    .filter(Boolean)
    .join(' · ')
  const show = (id: string) => {
    const node = doc.nodes[id]
    const p = readImage(node)
    if (node && p) view.glide(fit(nodeRect(node, p), view.viewport, 200, 1.5))
  }
  return (
    <Flyout close={close} size="wide">
      <h3>队列</h3>
      {list.length === 0 && <p className="quiet">没有在跑的，也没有失败的。</p>}
      {list.map((r) => {
        const p = readImage(doc.nodes[r.node])
        const text =
          r.state === 'running'
            ? `${r.phase ?? '生成中'} ${Math.round(r.progress * 100)}%${costText(r)}`
            : r.state === 'queued'
              ? `排队中${costText(r)}`
              : `失败：${r.message}`
        return (
          <div key={r.node} className="run">
            <button className="link" onClick={() => show(r.node)}>
              {p?.name ?? '?'}
            </button>
            <span className={r.state === 'failed' ? 'bad' : 'quiet'}>{text}</span>
            {r.state === 'running' && <progress value={r.progress} />}
            {r.state === 'failed' ? (
              <button onClick={() => void act.run(store, [r.node])}>重试</button>
            ) : (
              <button onClick={() => void api.cancel(r.node)}>取消</button>
            )}
          </div>
        )
      })}
      {totals && <p className="quiet spent">{totals}</p>}
    </Flyout>
  )
}

function ZoomMenu({ store, view, close }: { store: Store; view: View; close: () => void }) {
  const doc = useStore(store, (s) => s.doc)
  const middle = () => ({ x: view.viewport.w / 2, y: view.viewport.h / 2 })
  const all = () =>
    bounds(
      Object.values(doc.nodes).flatMap((n) => {
        const p = readImage(n)
        return p ? [nodeRect(n, p)] : []
      }),
    )
  return (
    <Flyout close={close}>
      <Item hint={`${MOD}+`} onClick={() => view.glide(zoomAt(view.camera, middle(), 1.5), 200)}>
        放大
      </Item>
      <Item hint={`${MOD}-`} onClick={() => view.glide(zoomAt(view.camera, middle(), 1 / 1.5), 200)}>
        缩小
      </Item>
      <Item hint={`${MOD}0`} onClick={() => view.glide(zoomAt(view.camera, middle(), 1 / view.camera.z))}>
        100%
      </Item>
      <Item
        hint="⇧1"
        onClick={() => {
          const box = all()
          if (box) view.glide(fit(box, view.viewport, 120))
        }}
      >
        看全部
      </Item>
      <p className="quiet">鼠标滚轮或双指捏合缩放</p>
    </Flyout>
  )
}

function Toasts() {
  const toasts = useToasts()
  return (
    <div className="toasts" role="status">
      {toasts.map((t) => (
        <p key={t.id}>{t.text}</p>
      ))}
    </div>
  )
}
