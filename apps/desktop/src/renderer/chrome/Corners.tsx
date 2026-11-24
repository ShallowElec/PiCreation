/**
 * Everything that is not the canvas sits in the window's corners as plain words, and opens as a small panel next to
 * the word that was clicked: the project top left, settings and models bottom left, the queue and zoom bottom right.
 */
import { motion } from '@picreation/starry'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import type { Settings } from '../../shared/api'
import { readImage } from '../../shared/image'
import { api } from '../bridge'
import * as act from '../actions'
import { fit, zoomAt } from '../canvas/camera'
import { bounds, nodeRect } from '../canvas/geometry'
import { useView, type View } from '../canvas/view'
import { isEnter } from '../keys'
import { MOD, stepName, tierName } from '../labels'
import { useStore, type Store } from '../store'
import { useToasts } from '../toast'

type Panel = 'project' | 'settings' | 'models' | 'queue' | 'zoom'

export function Corners({ store, view }: { store: Store; view: View }) {
  const [panel, setPanel] = useState<Panel | null>(null)
  const project = useStore(store, (s) => s.project)
  const runs = useStore(store, (s) => s.runs)
  const zoom = useView(view, (v) => Math.round(v.camera.z * 100))
  const open = useView(view, (v) => v.open !== null)
  const doc = useStore(store, (s) => s.doc)
  // Runs of pictures that are gone are not shown anywhere, so they are not counted either.
  const shown = [...runs.values()].filter((r) => doc.nodes[r.node])
  const active = shown.filter((r) => r.state !== 'failed').length
  const failed = shown.filter((r) => r.state === 'failed').length
  const toggle = (p: Panel) => setPanel((current) => (current === p ? null : p))
  const close = () => setPanel(null)

  return (
    <>
      <div className="corner top-left">
        <button className="project" onClick={() => toggle('project')} aria-expanded={panel === 'project'}>
          {project.name}
        </button>
        {panel === 'project' && <ProjectMenu store={store} close={close} />}
      </div>
      <div className="corner bottom-left">
        {open && (
          <button className="strong" onClick={() => view.closeDepth()}>
            ← 回到画布
          </button>
        )}
        <button onClick={() => toggle('settings')} aria-expanded={panel === 'settings'}>
          设置
        </button>
        <button onClick={() => toggle('models')} aria-expanded={panel === 'models'}>
          模型
        </button>
        {panel === 'settings' && <SettingsPanel store={store} close={close} />}
        {panel === 'models' && <ModelsPanel store={store} close={close} />}
      </div>
      <div className="corner bottom-right">
        <button onClick={() => toggle('queue')} aria-expanded={panel === 'queue'} className={failed ? 'bad' : ''}>
          {active ? `队列 · ${active}` : failed ? `队列 · ${failed} 个失败` : '队列'}
        </button>
        <button onClick={() => toggle('zoom')} aria-expanded={panel === 'zoom'} aria-label="缩放">
          {zoom}%
        </button>
        {panel === 'queue' && <QueuePanel store={store} view={view} close={close} />}
        {panel === 'zoom' && <ZoomMenu store={store} view={view} close={close} />}
      </div>
      <Toasts />
    </>
  )
}

/** A panel that unfolds from its corner word and folds away on Escape or a click elsewhere. */
function Flyout({ close, children, wide }: { close: () => void; children: ReactNode; wide?: boolean }) {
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
    <div ref={ref} className={`flyout${wide ? ' wide' : ''}`}>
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
  const history = useStore(store, (s) => s.history)
  const [renaming, setRenaming] = useState(false)
  const failed = act.failed
  return (
    <Flyout close={close}>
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
      <Item onClick={() => void api.openProject().then(close, failed)}>打开项目…</Item>
      <Item onClick={() => void api.revealProject().then(close, failed)}>在文件夹中显示</Item>
      <hr />
      <Item onClick={() => void act.undo()} hint={`${MOD}Z`} disabled={!history.undo}>
        撤销{history.undo ? `「${stepName(history.undo)}」` : ''}
      </Item>
      <Item onClick={() => void act.redo()} hint={`${MOD}⇧Z`} disabled={!history.redo}>
        重做{history.redo ? `「${stepName(history.redo)}」` : ''}
      </Item>
      <p className="quiet path">{project.dir}</p>
    </Flyout>
  )
}

const SIZES: [number, number][] = [
  [1024, 1024],
  [1024, 768],
  [768, 1024],
  [1344, 768],
  [768, 1344],
]

function SettingsPanel({ store, close }: { store: Store; close: () => void }) {
  const settings = useStore(store, (s) => s.settings)
  const backend = useStore(store, (s) => s.backend)
  const save = (patch: Partial<Settings>) => {
    const next = { ...settings, ...patch }
    store.set({ settings: next })
    void api.saveSettings(next).catch(act.failed)
  }
  const model = backend.models.find((m) => m.id === settings.model)
  return (
    <Flyout close={close} wide>
      <h3>新图的默认值</h3>
      <label className="row">
        <span>模型</span>
        <select
          value={settings.model}
          onChange={(e) =>
            save({ model: e.target.value, tier: backend.models.find((m) => m.id === e.target.value)?.tiers[0] ?? settings.tier })
          }
        >
          {backend.models.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name}
            </option>
          ))}
        </select>
      </label>
      <label className="row">
        <span>档位</span>
        <select value={settings.tier} onChange={(e) => save({ tier: e.target.value })}>
          {(model?.tiers ?? []).map((t) => (
            <option key={t} value={t}>
              {tierName(t)}
            </option>
          ))}
        </select>
      </label>
      <label className="row">
        <span>尺寸</span>
        <select
          value={`${settings.width}x${settings.height}`}
          onChange={(e) => {
            const [width, height] = e.target.value.split('x').map(Number)
            if (width && height) save({ width, height })
          }}
        >
          {SIZES.map(([w, h]) => (
            <option key={`${w}x${h}`} value={`${w}x${h}`}>
              {w}×{h}
            </option>
          ))}
        </select>
      </label>
      <label className="row">
        <span>每次张数</span>
        <select value={settings.count} onChange={(e) => save({ count: Number(e.target.value) })}>
          {[1, 2, 3, 4].map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </select>
      </label>
      <h3>快捷键</h3>
      <dl className="keys">
        {[
          ['双击空白处', '新建一张图'],
          ['从图右边的点拖出', '连到另一张图，或在空白处用它画新图'],
          ['双击图 / Enter', '打开细节层'],
          ['滚轮 / ↑ ↓ / 1–5', '细节层之间移动'],
          [`${MOD}Enter`, '生成选中的图'],
          [`${MOD}D`, '做一张变体'],
          ['Delete', '删除选中的图或线'],
          [`${MOD}Z / ${MOD}⇧Z`, '撤销 / 重做'],
          ['空格 + 拖动', '平移'],
          [`${MOD}滚轮 / 双指捏合`, '缩放'],
          ['⇧1 / ⇧2', '看全部 / 看选中'],
          [`${MOD}0`, '缩放到 100%'],
          ['Esc', '退出 / 取消选择'],
        ].map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
    </Flyout>
  )
}

function ModelsPanel({ store, close }: { store: Store; close: () => void }) {
  const backend = useStore(store, (s) => s.backend)
  return (
    <Flyout close={close} wide>
      <h3>后端 · {backend.name}</h3>
      <p className="quiet">{backend.note}</p>
      <h3>模型</h3>
      {backend.models.map((m) => (
        <div key={m.id} className="row">
          <span>{m.name}</span>
          <span className="quiet">{m.tiers.map(tierName).join(' · ')}</span>
        </div>
      ))}
      <h3>LoRA</h3>
      <p>{backend.loras.map((l) => l.name).join(' · ')}</p>
      <h3>采样器</h3>
      <p>{backend.samplers.join(' · ')}</p>
    </Flyout>
  )
}

function QueuePanel({ store, view, close }: { store: Store; view: View; close: () => void }) {
  const runs = useStore(store, (s) => s.runs)
  const doc = useStore(store, (s) => s.doc)
  const list = [...runs.values()].filter((r) => doc.nodes[r.node])
  const show = (id: string) => {
    const node = doc.nodes[id]
    const p = readImage(node)
    if (node && p) view.glide(fit(nodeRect(node, p), view.viewport, 200, 1.5))
  }
  return (
    <Flyout close={close} wide>
      <h3>队列</h3>
      {list.length === 0 && <p className="quiet">没有在跑的，也没有失败的。</p>}
      {list.map((r) => {
        const p = readImage(doc.nodes[r.node])
        const text =
          r.state === 'running' ? `生成中 ${Math.round(r.progress * 100)}%` : r.state === 'queued' ? '排队中' : `失败：${r.message}`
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
      <p className="quiet">双指捏合或 {MOD}滚轮缩放</p>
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
