/**
 * Comparing: the chosen pictures leave their places on the canvas and line up side by side, at one height, while the
 * canvas steps back. Zooming or panning one zooms and pans them all to the same spot, so a detail can be looked at in
 * every one at once. Videos play side by side, muted and looping. Each can be liked right there; ← → bring the next
 * few; Escape sends them back to their places.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { assetUrl } from '@picreation/kernel/shared/api'
import { currentResult, kindOf, readImage, shownResult } from '@picreation/kernel/shared/image'
import * as act from '../actions'
import { Globe, Heart, IconButton, Machine, Models, Monitor } from '../icons'
import { modelTitle, tierName } from '../labels'
import { duration } from '../motion'
import { sparkleOutline } from '../sparkle'
import { holds, useStore, type Store } from '../store'
import { Chip, KeyHints } from '../ui/labels'
import type { Rect } from './camera'

/** How many pictures are compared at once. */
const PER_PAGE = 4
const FLIGHT_MS = 420
const GAP = 24
const SIDE = 72
const TOP = 72
/** Room below the pictures for their names and hearts, and the pager. */
const BOTTOM = 150

interface Props {
  store: Store
  ids: string[]
  /** Where each picture is on screen now, to fly from and back to. */
  from(id: string): Rect | null
  viewport: { w: number; h: number }
  onClose(): void
}

/** The shared zoom: a scale and the point of the pictures, as shares of their width and height, at the slots' middles. */
interface Look {
  scale: number
  cx: number
  cy: number
}
const WHOLE: Look = { scale: 1, cx: 0.5, cy: 0.5 }

export function CompareView({ store, ids, from, viewport, onClose }: Props) {
  const doc = useStore(store, (s) => s.doc)
  const backend = useStore(store, (s) => s.backend)
  const library = useStore(store, (s) => s.models.models)
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const [page, setPage] = useState(0)
  const [look, setLook] = useState<Look>(WHOLE)
  const [hovered, setHovered] = useState<string | null>(null)
  const [leaving, setLeaving] = useState(false)
  const slots = useRef(new Map<string, HTMLDivElement>())
  const pages = Math.ceil(ids.length / PER_PAGE)
  const shown = ids.slice(page * PER_PAGE, page * PER_PAGE + PER_PAGE).flatMap((id) => {
    const p = readImage(doc.nodes[id])
    const r = p && shownResult(p)
    // What made the picture, so pictures of one recipe made with several models tell themselves apart.
    const made = p && currentResult(p)?.made?.recipe
    const model = made && backend.models.find((m) => m.id === made.model)
    const by = model && backend.backends.find((b) => b.id === model.backend)
    return p && r
      ? [
          {
            id,
            name: p.name,
            model: made && modelTitle(backend, library, made),
            // The tier only tells pictures apart where the model has more than one.
            tier: made && model && model.tiers.length > 1 ? tierName(made.tier) : undefined,
            by,
            asset: r.asset,
            video: kindOf(r) === 'video',
            aspect: r.width / r.height,
            liked: !!p.results[p.current]?.liked,
          },
        ]
      : []
  })

  // One height for all, as large as the window allows; narrower when the widths would not fit.
  const height = Math.min(
    viewport.h - TOP - BOTTOM,
    (viewport.w - 2 * SIDE - GAP * (shown.length - 1)) /
      Math.max(
        0.1,
        shown.reduce((sum, s) => sum + s.aspect, 0),
      ),
  )
  const total = shown.reduce((sum, s) => sum + s.aspect * height, 0) + GAP * (shown.length - 1)
  let x = (viewport.w - total) / 2
  const places = shown.map((s) => {
    const rect = { x, y: TOP + (viewport.h - TOP - BOTTOM - height) / 2, w: s.aspect * height, h: height }
    x += rect.w + GAP
    return rect
  })

  /** Flies each picture between its place on the canvas and its slot; `back` the other way. */
  const fly = useCallback(
    (back: boolean) => {
      const ms = duration('glide', FLIGHT_MS)
      const flights = [...slots.current.entries()].flatMap(([id, el]) => {
        const start = from(id)
        const box = el.getBoundingClientRect()
        if (!start || !box.width) return []
        const canvas = `translate(${start.x - box.x}px, ${start.y - box.y}px) scale(${start.w / box.width}, ${start.h / box.height})`
        const frames = [{ transform: canvas }, { transform: 'none' }]
        return [el.animate(back ? frames.reverse() : frames, { duration: ms, easing: 'cubic-bezier(.22,.8,.24,1)', fill: 'both' })]
      })
      // A faint trace of light along the pictures' edges while they travel.
      let frame = requestAnimationFrame(function shed() {
        for (const el of slots.current.values()) {
          const b = el.getBoundingClientRect()
          sparkleOutline({ x: b.x, y: b.y, w: b.width, h: b.height }, 1)
        }
        if (flights.some((f) => f.playState === 'running')) frame = requestAnimationFrame(shed)
      })
      return Promise.all(flights.map((f) => f.finished)).finally(() => cancelAnimationFrame(frame))
    },
    [from],
  )

  useLayoutEffect(() => {
    void fly(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the pictures fly in once, when comparing starts
  }, [])

  const close = useCallback(() => {
    if (leaving) return
    setLeaving(true)
    setLook(WHOLE)
    void fly(true).then(onClose)
  }, [fly, leaving, onClose])

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        close()
      } else if (e.key === 'ArrowRight' && page < pages - 1) {
        setPage(page + 1)
        setLook(WHOLE)
      } else if (e.key === 'ArrowLeft' && page > 0) {
        setPage(page - 1)
        setLook(WHOLE)
      } else if (e.key.toLowerCase() === 'l' && hovered && mayEdit) {
        const s = shown.find((x) => x.id === hovered)
        if (s) void act.like(store, [s.id], !s.liked)
      } else if (e.key === '0') setLook(WHOLE)
      else return
      e.preventDefault()
    }
    window.addEventListener('keydown', key, true)
    return () => window.removeEventListener('keydown', key, true)
  }, [close, hovered, mayEdit, page, pages, shown, store])

  /** Zooms all by `factor` about the point under the pointer in the slot it is over. */
  const wheel = (e: React.WheelEvent) => {
    const box = e.currentTarget.getBoundingClientRect()
    const fx = (e.clientX - box.left) / box.width
    const fy = (e.clientY - box.top) / box.height
    setLook((l) => {
      const scale = Math.min(12, Math.max(1, l.scale * Math.exp(-e.deltaY * 0.0015)))
      // The picture point under the pointer stays under it.
      const px = l.cx + (fx - 0.5) / l.scale
      const py = l.cy + (fy - 0.5) / l.scale
      return { scale, cx: px - (fx - 0.5) / scale, cy: py - (fy - 0.5) / scale }
    })
  }

  const drag = (e: React.PointerEvent) => {
    if (e.button !== 0 && e.button !== 1 && e.button !== 2) return
    const el = e.currentTarget as HTMLElement
    el.setPointerCapture(e.pointerId)
    const box = el.getBoundingClientRect()
    let last = { x: e.clientX, y: e.clientY }
    const move = (m: PointerEvent) => {
      const dx = (m.clientX - last.x) / box.width
      const dy = (m.clientY - last.y) / box.height
      last = { x: m.clientX, y: m.clientY }
      setLook((l) => ({ ...l, cx: l.cx - dx / l.scale, cy: l.cy - dy / l.scale }))
    }
    const up = () => {
      el.removeEventListener('pointermove', move)
      el.removeEventListener('pointerup', up)
    }
    el.addEventListener('pointermove', move)
    el.addEventListener('pointerup', up)
  }

  return (
    <div className={`compare${leaving ? ' leaving' : ''}`} role="dialog" aria-label="对比">
      {shown.map((s, i) => {
        const rect = places[i]!
        const style = { left: rect.x, top: rect.y, width: rect.w, height: rect.h } as CSSProperties
        // The shared point sits at the slot's middle, at the shared scale.
        const inner = {
          transform: `translate(${(0.5 - look.cx * look.scale) * rect.w}px, ${(0.5 - look.cy * look.scale) * rect.h}px) scale(${look.scale})`,
        } as CSSProperties
        return (
          <div key={s.id} className="compare-item" onPointerEnter={() => setHovered(s.id)} onPointerLeave={() => setHovered(null)}>
            <div
              ref={(el) => {
                if (el) slots.current.set(s.id, el)
                else slots.current.delete(s.id)
              }}
              className="compare-slot"
              style={style}
              onWheel={wheel}
              onPointerDown={drag}
              onDoubleClick={() => setLook(WHOLE)}
            >
              {s.video ? (
                <video src={assetUrl(s.asset)} aria-label={s.name} style={inner} autoPlay muted loop playsInline />
              ) : (
                <img src={assetUrl(s.asset)} alt={s.name} draggable={false} style={inner} />
              )}
            </div>
            <div className="compare-label" style={{ left: rect.x, top: rect.y + rect.h + 14, width: rect.w }}>
              <span>{s.name}</span>
              {s.model && <Chip icon={<Models />}>{s.model}</Chip>}
              {s.tier && <Chip>{s.tier}</Chip>}
              {s.by && <Chip icon={s.by.machine ? <Machine /> : s.by.cloud ? <Globe /> : <Monitor />}>{s.by.name}</Chip>}
              {mayEdit && (
                <IconButton label={s.liked ? '取消喜欢 L' : '喜欢 L'} onClick={() => void act.like(store, [s.id], !s.liked)}>
                  <Heart filled={s.liked} />
                </IconButton>
              )}
            </div>
          </div>
        )
      })}
      <div className="compare-foot">
        {pages > 1 && (
          <span className="compare-pager">
            <button aria-label="上一组 ←" disabled={page === 0} onClick={() => (setPage(page - 1), setLook(WHOLE))}>
              ‹
            </button>
            {page * PER_PAGE + 1}–{page * PER_PAGE + shown.length} / {ids.length}
            <button aria-label="下一组 →" disabled={page >= pages - 1} onClick={() => (setPage(page + 1), setLook(WHOLE))}>
              ›
            </button>
          </span>
        )}
        <KeyHints
          keys={[
            ['滚轮', '同步缩放'],
            ['拖动', '同步平移'],
            ['双击', '复原'],
            ['Esc', '返回画布'],
          ]}
        />
      </div>
    </div>
  )
}
