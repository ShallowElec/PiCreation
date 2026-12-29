import { useState, type ReactNode } from 'react'
import { maskAt, type Effect, type Mask } from '@picreation/kernel/shared/effects'
import { ArrowBack, ArrowForward, IconButton } from '../icons'
import { Field, NumberField } from './InspectorFields'

type Points = NonNullable<Mask['points']>
type Point = Points[number]
interface Props {
  effect: Effect
  aspect: number
  change(effect: Effect): void
  disabled: boolean
  frame: number | undefined
  span: { start: number; frames: number; excluded?: boolean }
  onSeek: ((frame: number) => void) | undefined
  onTrack: (() => void) | undefined
  fail(message: string): void
}

const within = (n: number) => Math.min(1, Math.max(0, n))
const diamond: Points = [
  { x: 0.5, y: 0 },
  { x: 1, y: 0.5 },
  { x: 0.5, y: 1 },
  { x: 0, y: 0.5 },
]
const looks = { cinema: '电影', amber: '琥珀', cyan: '青调', mono: '黑白' }

/** Coordinates are relative to the moving box, not the entire picture. Only pointer-up writes history. */
function Polygon({
  points,
  aspect,
  disabled,
  change,
  percent,
}: {
  points: Points
  aspect: number
  disabled: boolean
  change(points: Points): void
  percent(label: string, value: number, set: (value: number) => void): ReactNode
}) {
  const [selected, select] = useState(0)
  const [drag, setDrag] = useState<{ pointer: number; from: Points; rect: DOMRect; index: number; vertex: Point }>()
  const index = Math.min(points.length - 1, selected)
  const shown = drag?.from === points && !disabled ? points.with(drag.index, drag.vertex) : points
  const point = shown[index]!
  const add = () => {
    const next = points[(index + 1) % points.length]!
    change(points.toSpliced(index + 1, 0, { x: (point.x + next.x) / 2, y: (point.y + next.y) / 2 }))
    select(index + 1)
  }
  return (
    <>
      <div
        className="film-mask-shape"
        role="group"
        aria-label="多边形遮罩顶点"
        data-locked={disabled || undefined}
        style={{ aspectRatio: aspect, maxWidth: Math.max(72, aspect * 180) }}
      >
        <svg aria-hidden="true" viewBox="0 0 100 100" preserveAspectRatio="none">
          <polygon points={shown.map((p) => `${p.x * 100},${p.y * 100}`).join(' ')} fillRule="evenodd" vectorEffect="non-scaling-stroke" />
        </svg>
        {shown.map(({ x, y }, i) => (
          <button
            key={i}
            type="button"
            aria-label={`顶点 ${i + 1}`}
            aria-pressed={index === i}
            style={{ left: `${x * 100}%`, top: `${y * 100}%` }}
            onClick={() => select(i)}
            onPointerDown={(e) => {
              if (e.button !== 0 || disabled || drag) return
              const rect = e.currentTarget.parentElement!.getBoundingClientRect()
              if (!rect.width || !rect.height) return
              select(i)
              e.currentTarget.setPointerCapture(e.pointerId)
              setDrag({ pointer: e.pointerId, from: points, rect, index: i, vertex: points[i]! })
            }}
            onPointerMove={(e) => {
              if (!drag || drag.pointer !== e.pointerId) return
              const { rect } = drag
              setDrag({
                ...drag,
                vertex: { x: within((e.clientX - rect.left) / rect.width), y: within((e.clientY - rect.top) / rect.height) },
              })
            }}
            onPointerUp={(e) => {
              if (!drag || drag.pointer !== e.pointerId) return
              setDrag(undefined)
              if (disabled || drag.from !== points) return
              const old = points[drag.index]!
              if (old.x !== drag.vertex.x || old.y !== drag.vertex.y) change(shown)
            }}
            onLostPointerCapture={() => setDrag(undefined)}
            onPointerCancel={() => setDrag(undefined)}
            onKeyDown={(e) => {
              if (drag && e.key === 'Escape') {
                e.stopPropagation()
                setDrag(undefined)
                return
              }
              if (disabled || drag || e.metaKey || e.ctrlKey || e.altKey) return
              const dx = Number(e.key === 'ArrowRight') - Number(e.key === 'ArrowLeft')
              const dy = Number(e.key === 'ArrowDown') - Number(e.key === 'ArrowUp')
              if (!dx && !dy) return
              e.preventDefault()
              select(i)
              const step = e.shiftKey ? 0.1 : 0.01
              change(points.with(i, { x: within(x + dx * step), y: within(y + dy * step) }))
            }}
          />
        ))}
      </div>
      <div className="film-fx-line film-inspector-actions">
        <Field label="顶点">
          <select aria-label="遮罩顶点" value={index} onChange={(e) => select(Number(e.currentTarget.value))}>
            {points.map((_, i) => (
              <option key={i} value={i}>
                {i + 1} / {points.length}
              </option>
            ))}
          </select>
        </Field>
        <button type="button" disabled={disabled || points.length >= 32} onClick={add}>
          插入顶点
        </button>
        <button type="button" disabled={disabled || points.length <= 3} onClick={() => change(points.toSpliced(index, 1))}>
          删除顶点
        </button>
      </div>
      <div className="film-inspector-grid film-text-grid">
        {percent('顶点 X', point.x, (x) => change(points.with(index, { ...point, x })))}
        {percent('顶点 Y', point.y, (y) => change(points.with(index, { ...point, y })))}
      </div>
    </>
  )
}

export function EffectParameters({ effect, aspect, change, disabled, frame, span, onSeek, onTrack, fail }: Props) {
  const [position, setPosition] = useState(0)
  const percent = (label: string, value: number, set: (value: number) => void, min = 0, max = 100, locked = false) => (
    <NumberField
      label={label}
      unit="%"
      value={Number((value * 100).toFixed(3))}
      step={min === 0.1 ? 0.1 : 1}
      min={min}
      max={max}
      disabled={disabled || locked}
      onValue={(n) => (Number.isFinite(n) && n >= min && n <= max ? set(n / 100) : fail(`${label}范围为 ${min} 到 ${max}%`))}
    />
  )
  const { mask } = effect
  const setMask = (mask: Mask) => change({ ...effect, mask })
  const shape = (shape: Mask['shape'] | '') => {
    if (!shape) {
      if (effect.type === 'mask') return
      const { mask: _, ...unmasked } = effect
      return change(unmasked)
    }
    setMask({
      ...(mask ?? { x: 0.5, y: 0.5, width: 0.5, height: 0.5 }),
      shape,
      ...(shape === 'polygon' && { points: mask?.points ?? diamond }),
    })
  }
  const maskFields = (mask: Mask) => {
    const at = frame === undefined ? position : frame - span.start
    const local = Math.max(0, Math.min(span.frames - 1, at))
    const outside = !!span.excluded || local !== at
    const canSeek = !span.excluded && (!!onSeek || frame === undefined)
    const seek = (n: number) => {
      if (!Number.isInteger(n) || n < 0 || n >= span.frames) return fail(`遮罩帧范围为 0 到 ${span.frames - 1}`)
      if (onSeek) onSeek(span.start + n)
      else setPosition(n)
    }
    const keys = mask.keys ?? []
    const { x, y } = maskAt(mask, local)
    const current = keys.findIndex((key) => key.frame === local)
    const before = keys.findLast((key) => key.frame < at && key.frame < span.frames)
    const after = keys.find((key) => key.frame > at && key.frame < span.frames)
    const full = current === -1 && keys.length >= 64
    const keyAt = (x: number, y: number) => {
      const point = { frame: local, x, y }
      setMask({ ...mask, keys: current < 0 ? [...keys, point].sort((a, b) => a.frame - b.frame) : keys.with(current, point) })
    }
    const move = (x: number, y: number) => (keys.length ? keyAt(x, y) : setMask({ ...mask, x, y }))
    const remove = (all: boolean) => {
      const { keys: _, ...rest } = mask
      setMask(all ? { ...rest, x, y } : keys.length > 1 ? { ...rest, keys: keys.toSpliced(current, 1) } : rest)
    }
    return (
      <>
        <div className="film-motion-nav">
          {outside ? (
            <button type="button" className="film-inspector-link" disabled={!canSeek} onClick={() => seek(local)}>
              定位到遮罩
            </button>
          ) : (
            <NumberField label="遮罩帧" min={0} max={span.frames - 1} value={local} disabled={!canSeek} onValue={seek} />
          )}
          <IconButton small label="上一个遮罩关键帧" disabled={!canSeek || !before} onClick={() => before && seek(before.frame)}>
            <ArrowBack />
          </IconButton>
          <button
            type="button"
            aria-label={current < 0 ? '添加遮罩关键帧' : '删除遮罩关键帧'}
            disabled={disabled || outside || full}
            onClick={() => (current < 0 ? keyAt(x, y) : remove(false))}
          >
            {current < 0 ? '加关键帧' : '删关键帧'}
          </button>
          <IconButton small label="下一个遮罩关键帧" disabled={!canSeek || !after} onClick={() => after && seek(after.frame)}>
            <ArrowForward />
          </IconButton>
        </div>
        {full && <p className="film-inspector-note">已有 64 个关键帧，请定位到已有关键帧调整</p>}
        <div className="film-inspector-grid film-text-grid">
          {percent('中心 X', x, (n) => move(n, y), 0, 100, !!keys.length && (outside || full))}
          {percent('中心 Y', y, (n) => move(x, n), 0, 100, !!keys.length && (outside || full))}
          {percent('遮罩宽', mask.width, (width) => setMask({ ...mask, width }), 0.1, 200)}
          {percent('遮罩高', mask.height, (height) => setMask({ ...mask, height }), 0.1, 200)}
          {percent('羽化', mask.feather ?? 0, (feather) => setMask({ ...mask, feather }))}
          <div className="film-inspector-actions">
            <button
              type="button"
              aria-pressed={!!mask.invert}
              disabled={disabled}
              onClick={() => setMask({ ...mask, invert: !mask.invert })}
            >
              反转遮罩
            </button>
          </div>
        </div>
        {mask.shape === 'polygon' && mask.points && (
          <Polygon
            points={mask.points}
            aspect={(aspect * mask.width) / mask.height}
            disabled={disabled}
            change={(points) => setMask({ ...mask, points })}
            percent={percent}
          />
        )}
        {(onTrack || !!keys.length) && (
          <div className="film-inspector-actions">
            {onTrack && (
              <button type="button" disabled={disabled} onClick={onTrack}>
                从首帧跟踪遮罩
              </button>
            )}
            {!!keys.length && (
              <button type="button" disabled={disabled} onClick={() => remove(true)} data-tip="保留当前位置">
                清除轨迹 · {keys.length} 帧
              </button>
            )}
          </div>
        )}
        {onTrack && !!keys.length && <p className="film-inspector-note">应用跟踪结果后将替换现有位置关键帧</p>}
      </>
    )
  }
  return (
    <div className="film-fx-editor">
      {effect.type === 'lut' && (
        <Field label="LUT">
          <select
            aria-label="LUT"
            value={effect.look}
            disabled={disabled}
            onChange={(e) => change({ ...effect, look: e.currentTarget.value as keyof typeof looks })}
          >
            {Object.entries(looks).map(([value, name]) => (
              <option key={value} value={value}>
                {name}
              </option>
            ))}
          </select>
        </Field>
      )}
      {'amount' in effect && percent('强度', effect.amount, (amount) => change({ ...effect, amount }))}
      {effect.type === 'tones' && (
        <div className="film-inspector-grid film-text-grid">
          {percent('高光', effect.highlights, (highlights) => change({ ...effect, highlights }), -100)}
          {percent('阴影', effect.shadows, (shadows) => change({ ...effect, shadows }), -100)}
        </div>
      )}
      {effect.type === 'key' && (
        <>
          <Field label="抠像色" hint={effect.color.toUpperCase()}>
            <input
              type="color"
              aria-label="抠像色"
              disabled={disabled}
              value={effect.color}
              onChange={(e) => change({ ...effect, color: e.currentTarget.value })}
            />
          </Field>
          <div className="film-inspector-grid film-text-grid">
            {percent('相似度', effect.similarity, (similarity) => change({ ...effect, similarity }), 1)}
            {percent('柔和度', effect.softness, (softness) => change({ ...effect, softness }))}
          </div>
        </>
      )}
      <Field label="遮罩">
        <select
          aria-label="遮罩形状"
          disabled={disabled}
          value={mask?.shape ?? ''}
          onChange={(e) => shape(e.currentTarget.value as Mask['shape'] | '')}
        >
          {effect.type !== 'mask' && <option value="">无</option>}
          <option value="rectangle">矩形</option>
          <option value="ellipse">椭圆</option>
          <option value="polygon">多边形</option>
        </select>
      </Field>
      {mask && maskFields(mask)}
    </div>
  )
}
