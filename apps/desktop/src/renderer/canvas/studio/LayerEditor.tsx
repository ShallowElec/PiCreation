import { equal } from '@picreation/core'
import { thumbUrl } from '@picreation/kernel/shared/api'
import { cardTitle, IMAGE, nodeRect, readImage, type ImageParams, type Result } from '@picreation/kernel/shared/image'
import type { Layer, StudioMedia } from '@picreation/kernel/shared/studio'
import { useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { wordsOf } from '../../../shared/failure'
import { allRects } from '../../actions/added'
import { send } from '../../actions/commands'
import { download } from '../../actions/files'
import { api, randomId } from '../../bridge'
import { Again, Eye, IconButton, Off, Redo, ToBack, ToFront, Trash, Undo } from '../../icons'
import { holds, useStore, type Store } from '../../store'
import type { Point } from '../camera'
import { besides } from '../geometry'
import { MediaPicker, mediaUrl } from './fields'
import { PictureSurface, type SurfaceStart } from './PictureSurface'
import './layerEditor.css'

interface Props {
  store: Store
  id: string
  resultIndex: number
  source: StudioMedia
  layers: Layer[]
  onDirty(dirty: boolean): void
  onBusy(busy: boolean): void
  onApplied(): void
  onSplit(media: StudioMedia): void
}

type Plan = { layers: Layer[]; index: number; removed: { layer: Layer; index: number }[] }
type Action = 'apply' | 'card' | 'split' | 'png' | 'psd' | 'svg' | 'webp'
const tasks = {
  apply: '正在合成图层…',
  card: '正在添加素材卡…',
  split: '正在准备图层…',
  png: '正在准备 PNG…',
  psd: '正在准备 PSD…',
  svg: '正在准备 SVG…',
  webp: '正在准备视差动图…',
}
const clamp = (v: number) => Math.max(-2, Math.min(2, v))
const percent = (value: number) => `${Math.round(value * 100)}%`
const move = (l: Layer, dx: number, dy: number) => ({ ...l, x: clamp(l.x + dx), y: clamp(l.y + dy) })
const zoom = (l: Layer, scale: number, centred = true) => {
  scale = Math.max(0.01, Math.min(4, scale))
  const offset = centred ? (l.scale - scale) / 2 : 0
  return { ...move(l, offset, offset), scale }
}
const frame = ({ x, y, scale }: Layer) => ({ left: `${x * 100}%`, top: `${y * 100}%`, width: `${scale * 100}%`, height: `${scale * 100}%` })

/** A tap selects through transparent pixels and the empty margins of a replacement fitted inside the layer. */
function hit(images: HTMLCollection, layers: Layer[], aspect: number, point: Point) {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 1
  const ctx = canvas.getContext('2d')
  if (!ctx) return -1
  for (let i = layers.length - 1; i >= 0; i--) {
    const layer = layers[i]!
    const image = images[i] as HTMLImageElement
    if (!layer.visible || !layer.opacity || !image.naturalWidth) continue
    const ratio = image.naturalWidth / image.naturalHeight / aspect
    const x = ((point.x - layer.x) / layer.scale - 0.5) / Math.min(1, ratio) + 0.5
    const y = ((point.y - layer.y) / layer.scale - 0.5) / Math.min(1, 1 / ratio) + 0.5
    if (x < 0 || x >= 1 || y < 0 || y >= 1) continue
    ctx.clearRect(0, 0, 1, 1)
    ctx.drawImage(image, Math.floor(x * image.naturalWidth), Math.floor(y * image.naturalHeight), 1, 1, 0, 0, 1, 1)
    if (ctx.getImageData(0, 0, 1, 1).data[3]) return i
  }
  return -1
}

/** The local preview follows a range gesture; releasing it adds just one edit to the history. */
function Range({
  name,
  min,
  max,
  value,
  preview,
  commit,
}: {
  name: string
  min: number
  max: number
  value: number
  preview(v?: number): void
  commit(v: number): void
}) {
  const sliding = useRef(false)
  const finish = (input: HTMLInputElement) => {
    if (!sliding.current) return
    sliding.current = false
    commit(Number(input.value) / 100)
  }
  return (
    <label className="layer-range">
      {name}
      <input
        type="range"
        min={min}
        max={max}
        value={Math.round(value * 100)}
        aria-label={name}
        aria-valuetext={percent(value)}
        onPointerDown={() => {
          sliding.current = true
        }}
        onChange={(e) => (sliding.current ? preview : commit)(Number(e.target.value) / 100)}
        onPointerUp={(e) => finish(e.currentTarget)}
        onBlur={(e) => finish(e.currentTarget)}
        onPointerCancel={() => {
          sliding.current = false
          preview()
        }}
      />
      <span className="ui-digits">{percent(value)}</span>
    </label>
  )
}

export function LayerEditor({ store, id, resultIndex, source, layers: saved, onDirty, onBusy, onApplied, onSplit }: Props) {
  const [visit] = useState(() => store.operation())
  const [start] = useState<Plan>(() => ({ layers: saved, index: saved.length - 1, removed: [] }))
  const [history, setHistory] = useState<{ past: Plan[]; now: Plan; next: Plan[] }>({ past: [], now: start, next: [] })
  const { past, now, next } = history
  const { layers, index, removed } = now
  const current = layers[index]
  const dirty = !equal(layers, start.layers)
  useLayoutEffect(() => onDirty(dirty), [dirty, onDirty])
  const [preview, show] = useState<Layer>()
  const [status, setStatus] = useState<Record<string, 'ready' | 'error'>>({})
  const [busy, setBusy] = useState<Action>()
  const [problem, fail] = useState('')
  const [notice, tell] = useState('')
  const [transformed, transform] = useState(false)
  const [dragged, drag] = useState<number>()
  const [target, dropAt] = useState<number>()
  const images = useRef<HTMLDivElement>(null)
  const grip = useRef<HTMLElement>(null)
  const canEdit = useStore(store, (s) => holds(s, 'edit'))
  const online = useStore(store, (s) => s.online)
  if (!current) return <p role="alert">此结果没有图层，请重新拆层。</p>

  const { width, height } = source
  const shown = preview ?? current
  const missing = layers.find((l) => status[l.asset] === 'error')
  const ready = layers.every((l) => status[l.asset] === 'ready')
  const visible = layers.filter((l) => l.visible && l.opacity > 0).length
  const reset = () => {
    show(undefined)
    fail('')
    tell('')
  }
  const select = (index: number) => {
    reset()
    setHistory({ ...history, now: { ...now, index } })
  }
  const commit = (patch: Partial<Plan>) => {
    reset()
    const edited = { ...now, ...patch }
    if (!equal(edited, now)) setHistory({ past: [...past.slice(-99), now], now: edited, next: [] })
  }
  const change = (layer: Layer, at = index) => commit({ layers: layers.with(at, layer) })
  const undo = () => {
    reset()
    if (past.length) setHistory({ past: past.slice(0, -1), now: past.at(-1)!, next: [...next, now] })
  }
  const redo = () => {
    reset()
    if (next.length) setHistory({ past: [...past, now], now: next.at(-1)!, next: next.slice(0, -1) })
  }
  const order = (from: number, to: number) => {
    if (to === from || to < 0 || to >= layers.length) return
    const moved = layers.slice()
    moved.splice(to, 0, ...moved.splice(from, 1))
    commit({ layers: moved, index: to })
  }
  const remove = () => {
    if (layers.length > 1)
      commit({
        layers: layers.toSpliced(index, 1),
        index: Math.min(index, layers.length - 2),
        removed: [...removed, { layer: current, index }],
      })
  }
  const restore = () => {
    const last = removed.at(-1)!
    commit({ layers: layers.toSpliced(last.index, 0, last.layer), index: last.index, removed: removed.slice(0, -1) })
  }

  const startDrag = (p: SurfaceStart) => {
    const resize = p.target === grip.current
    const place = ({ x, y }: Point) => {
      if (!resize) return move(current, x - p.x, y - p.y)
      const { width: w, height: h } = p.rect
      const delta = ((x - p.x) * w * w + (y - p.y) * h * h) / (w * w + h * h)
      return zoom(current, current.scale + delta, false)
    }
    return {
      move: (point: Point) => {
        if (current.visible) show(place(point))
      },
      cancel: () => show(undefined),
      end: (point: Point) => {
        show(undefined)
        if (!resize && Math.hypot((point.x - p.x) * p.rect.width, (point.y - p.y) * p.rect.height) < 3) {
          const i = hit(images.current!.children, layers, width / height, point)
          if (i >= 0) select(i)
        } else if (current.visible) change(place(point))
      },
    }
  }
  const nudge = (e: KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return
    const dx = Number(e.key === 'ArrowRight') - Number(e.key === 'ArrowLeft')
    const dy = Number(e.key === 'ArrowDown') - Number(e.key === 'ArrowUp')
    const step = e.shiftKey ? 10 : 1
    if (e.key === 'Delete' || e.key === 'Backspace') remove()
    else if (dx || dy) change(move(current, (dx * step) / width, (dy * step) / height))
    else if (e.key === '+' || e.key === '-') change(zoom(current, current.scale + (e.key === '+' ? step : -step) / 100))
    else return
    e.preventDefault()
    e.stopPropagation()
  }

  const run = async (action: Action) => {
    const check = () => {
      const card = readImage(store.state.doc.nodes[id])
      const result = card?.results[resultIndex]
      if (!visit.here() || !card || result?.asset !== source.asset || !equal(result.layers, start.layers))
        throw new Error('原图或项目已更改，请重新打开图层')
      if (!store.state.online) throw new Error('连接断开，请重新连接后再试')
      return card
    }
    const single = action === 'png' || action === 'card' || action === 'split'
    const layer = transformed ? { ...current, visible: true } : { ...current, visible: true, x: 0, y: 0, scale: 1, opacity: 1 }
    const edit = { id, resultIndex, asset: source.asset, layers: single ? [layer] : layers }
    reset()
    setBusy(action)
    onBusy(true)
    try {
      check()
      if (action === 'png' || action === 'svg' || action === 'psd' || action === 'webp') {
        const url = await api.prepareLayers(edit, action)
        check()
        download(url)
        tell(`已发起 ${action.toUpperCase()} 下载`)
        return
      }
      if (!holds(store.state, 'edit')) throw new Error('需要编辑权限才能添加卡片')
      // An untouched source is already the original full-frame PNG. Keep its asset and unmodified colour channels.
      const raw = single && !transformed && current.asset.endsWith('.png') && start.layers.some((l) => l.asset === current.asset)
      const result = raw ? { asset: current.asset, width, height } : await api.composeLayers(edit)
      const card = check()
      if (!holds(store.state, 'edit')) throw new Error('编辑权限已更改，未添加卡片')
      const still = { asset: result.asset, width: result.width, height: result.height }
      if (action === 'split') return onSplit({ ...still, kind: 'image' })
      const image: Result = single ? still : result
      const name = single ? current.name : `${cardTitle(store.state.doc, card)} · 合成`
      const params: ImageParams = { name, recipe: null, results: [image], current: 0, size: card.size, steps: [], outputs: {} }
      const position = besides(
        nodeRect(store.state.doc.nodes[id]!, card),
        { w: card.size, h: (card.size * height) / width },
        allRects(store),
      )
      const key = randomId()
      const nodes = [{ key, type: IMAGE, position, params }]
      let reason: string | undefined
      const outcome = await send(
        'canvas.paste',
        { nodes, edges: [] },
        { ...store.operation(), id: key, refused: (why) => (reason = why.message) },
      )
      if (!outcome.ok) throw new Error(reason ?? '未添加卡片，请确认画布状态后重试')
      if (!visit.here()) return
      if (action === 'card') return tell(`已在画布添加素材卡「${name}」`)
      const { ids } = outcome.result as { ids: [string] }
      const received = await store.received(visit.documentId, outcome.rev)
      if (!visit.here()) return
      onApplied()
      if (received) store.set({ showNode: ids[0] })
    } catch (error) {
      fail(wordsOf(error, '图层操作未完成，请重试').message)
    } finally {
      setBusy(undefined)
      onBusy(false)
    }
  }
  const singleReady = online && status[current.asset] === 'ready'
  const endDrop = () => {
    drag(undefined)
    dropAt(undefined)
  }
  return (
    <fieldset
      className="layer-editor"
      disabled={!!busy}
      aria-busy={!!busy}
      onKeyDown={(e) => {
        if (busy || e.nativeEvent.isComposing || !(e.ctrlKey || e.metaKey) || e.altKey) return
        if ((e.target as HTMLInputElement).type === 'text') return
        const key = e.key.toLowerCase()
        if (key !== 'z' && key !== 'y') return
        e.preventDefault()
        e.stopPropagation()
        if (key === 'y' || e.shiftKey) redo()
        else undo()
      }}
    >
      <div className="studio-picture">
        <div>
          <div className="studio-picture-row">
            <strong className="layer-current">{current.name}</strong>
            <small className="ui-digits">
              {width} × {height}
            </small>
            <IconButton small label="撤销图层编辑" disabled={!past.length} onClick={undo}>
              <Undo />
            </IconButton>
            <IconButton small label="重做图层编辑" disabled={!next.length} onClick={redo}>
              <Redo />
            </IconButton>
            <button className="btn small" type="button" disabled={!dirty} onClick={() => commit(start)}>
              恢复初始
            </button>
          </div>
          <PictureSurface
            source={source}
            className="layer-board"
            label="图层画布"
            description="点选图层，拖动选中层，方向键微调，加减号缩放"
            revision={now}
            onStart={startDrag}
            onKeyDown={nudge}
            ready={ready && !busy}
            customMedia={
              <div ref={images} className="layer-images">
                {layers.map((item, i) => {
                  const l = i === index ? shown : item
                  return (
                    <img
                      key={i}
                      src={mediaUrl(l.asset)}
                      alt=""
                      aria-label={`图层预览 ${i + 1}`}
                      draggable={false}
                      style={{ ...frame(l), opacity: l.visible ? l.opacity : 0 }}
                      onLoad={() => setStatus((s) => ({ ...s, [l.asset]: 'ready' }))}
                      onError={() => setStatus((s) => ({ ...s, [l.asset]: 'error' }))}
                    />
                  )
                })}
              </div>
            }
          >
            {shown.visible && (
              <div className="layer-frame" style={frame(shown)}>
                <i ref={grip} className="layer-grip" aria-hidden="true" />
              </div>
            )}
          </PictureSurface>
          <div className="studio-picture-row layer-help">
            {missing ? (
              <small role="alert">「{missing.name}」无法读取，请替换素材或移除图层。</small>
            ) : !ready ? (
              <small role="status">正在载入图层…</small>
            ) : (
              <small>{!visible ? '没有可见图层' : !current.visible ? '选中层已隐藏' : '点选图层 · 拖动选中层 · 方向键微调'}</small>
            )}
            <small className="ui-digits">
              X {Math.round(shown.x * width)} · Y {Math.round(shown.y * height)} px
            </small>
          </div>
        </div>
        <aside>
          <section>
            <div className="studio-picture-row">
              <strong className="layer-current">
                图层{' '}
                <small>
                  {visible} / {layers.length} 可见
                </small>
              </strong>
              <IconButton small label="上移一层" disabled={index === layers.length - 1} onClick={() => order(index, index + 1)}>
                <ToFront />
              </IconButton>
              <IconButton small label="下移一层" disabled={!index} onClick={() => order(index, index - 1)}>
                <ToBack />
              </IconButton>
              <IconButton small label="移除图层" disabled={layers.length === 1} onClick={remove}>
                <Trash />
              </IconButton>
            </div>
            <ol className="layer-list" aria-label="图层顺序" reversed>
              {layers.map((_, row) => {
                const i = layers.length - row - 1
                const l = layers[i]!
                return (
                  <li
                    key={i}
                    data-active={i === index}
                    data-drop={i === target && dragged !== undefined && i !== dragged ? (i > dragged ? 'above' : 'below') : undefined}
                    draggable={!busy}
                    onDragStart={(e) => {
                      e.dataTransfer.effectAllowed = 'move'
                      drag(i)
                    }}
                    onDragEnd={endDrop}
                    onDragOver={(e) => {
                      if (dragged !== undefined) {
                        e.preventDefault()
                        dropAt(i)
                      }
                    }}
                    onDrop={(e) => {
                      if (dragged !== undefined) {
                        e.preventDefault()
                        order(dragged, i)
                        endDrop()
                      }
                    }}
                  >
                    <IconButton
                      small
                      label={`${l.visible ? '隐藏' : '显示'}图层 ${i + 1}`}
                      onClick={() => change({ ...l, visible: !l.visible }, i)}
                    >
                      {l.visible ? <Eye /> : <Off />}
                    </IconButton>
                    <button
                      type="button"
                      className="layer-select"
                      aria-label={`选择图层 ${i + 1}`}
                      aria-pressed={index === i}
                      data-tip={l.name}
                      onClick={() => select(i)}
                    >
                      <img src={thumbUrl(l.asset)} alt="" draggable={false} />
                      <span>{l.name}</span>
                      <small className="ui-digits">{l.visible ? percent(l.opacity) : '隐藏'}</small>
                    </button>
                  </li>
                )
              })}
            </ol>
            {!!removed.length && (
              <button className="btn small layer-restore" type="button" aria-label="恢复移除的图层" onClick={restore}>
                恢复「{removed.at(-1)!.layer.name}」
              </button>
            )}
          </section>
          <section>
            <div className="studio-picture-row">
              <input
                type="text"
                className="layer-name"
                key={`${index}:${current.name}`}
                aria-label="图层名称"
                defaultValue={current.name}
                maxLength={240}
                onBlur={(e) => {
                  const name = e.target.value.trim() || current.name
                  e.target.value = name
                  if (name !== current.name) change({ ...current, name })
                }}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || (e.key !== 'Escape' && e.key !== 'Enter')) return
                  e.preventDefault()
                  e.stopPropagation()
                  if (e.key === 'Escape') e.currentTarget.value = current.name
                  e.currentTarget.blur()
                }}
              />
              <IconButton
                small
                label="重置位置和缩放"
                disabled={!current.x && !current.y && current.scale === 1}
                onClick={() => change({ ...current, x: 0, y: 0, scale: 1 })}
              >
                <Again />
              </IconButton>
            </div>
            <Range
              name="缩放"
              value={shown.scale}
              min={1}
              max={400}
              preview={(v) => show(v === undefined ? undefined : zoom(current, v))}
              commit={(v) => change(zoom(current, v))}
            />
            <Range
              name="不透明度"
              value={shown.opacity}
              min={0}
              max={100}
              preview={(opacity) => show(opacity === undefined ? undefined : { ...current, opacity })}
              commit={(opacity) => change({ ...current, opacity })}
            />
            <MediaPicker store={store} label="替换素材" kinds={['image']} onPick={({ asset }) => change({ ...current, asset })} />
          </section>
          <section>
            <div className="studio-picture-row">
              <strong>选中层</strong>
              <label className="layer-output">
                <input type="checkbox" checked={transformed} onChange={(e) => transform(e.target.checked)} />
                保留位置、缩放和透明度
              </label>
            </div>
            <div className="studio-picture-row">
              <button className="btn small" type="button" disabled={!canEdit || !singleReady} onClick={() => void run('split')}>
                拆分选中层
              </button>
              <button className="btn small" type="button" disabled={!canEdit || !singleReady} onClick={() => void run('card')}>
                转素材卡
              </button>
              <button className="btn small" type="button" disabled={!singleReady} onClick={() => void run('png')}>
                单层 PNG
              </button>
            </div>
          </section>
        </aside>
      </div>
      <footer className="studio-picture-row">
        <span className="layer-feedback" role={problem ? 'alert' : 'status'}>
          {busy
            ? tasks[busy]
            : problem ||
              (!online ? '连接已断开' : notice || (!canEdit ? '只有编辑者可以添加卡片' : '应用会新建可编辑的分层卡片，保留原图。'))}
        </span>
        <span data-tip={visible < 2 ? '视差动图需要至少两个可见图层' : 'WebP · 约 2 秒循环 · 长边不超过 720 像素，按图层前后顺序水平往返'}>
          <button
            type="button"
            className="btn small"
            aria-label="导出视差动图"
            aria-description={visible < 2 ? '需要至少两个可见图层' : 'WebP，约 2 秒循环，长边不超过 720 像素'}
            disabled={!online || !ready || visible < 2}
            onClick={() => void run('webp')}
          >
            导出视差动图
          </button>
        </span>
        <button type="button" className="btn small" disabled={!online || !ready} onClick={() => void run('psd')}>
          导出 PSD
        </button>
        <button type="button" className="btn small" disabled={!online || !ready} onClick={() => void run('svg')}>
          导出 SVG
        </button>
        <button
          type="button"
          className="btn primary"
          disabled={!canEdit || !online || !ready || !visible}
          onClick={() => void run('apply')}
        >
          应用为新卡片
        </button>
      </footer>
    </fieldset>
  )
}
