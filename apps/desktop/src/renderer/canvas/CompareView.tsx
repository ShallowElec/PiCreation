/**
 * Comparing: the chosen pictures leave their places on the canvas and line up side by side, at one height, while the
 * canvas steps back. Zooming or panning one zooms and pans them all to the same spot, so a detail can be looked at in
 * every one at once. Videos play side by side, muted and looping, under one play button and scrubber. Under each, what
 * it was made with differently from the first; each can be liked or focused right there; ← → bring the next few; the
 * way back in the top left, or Escape, sends them back to their places. Two results of one picture compare the same
 * way, both flying from its card.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { assetUrl } from '@picreation/kernel/shared/api'
import { cardTitle, currentResult, readImage, shownResult } from '@picreation/kernel/shared/image'
import { kindOf } from '@picreation/kernel/shared/media'
import * as act from '../actions'
import { FocusBack } from '../chrome/Header'
import { Check, Globe, Heart, IconButton, Machine, Models, Monitor, Play } from '../icons'
import { modelTitle, tierName } from '../labels'
import { duration } from '../motion'
import { sparkleOutline } from '../sparkle'
import { holds, useStore, type Store } from '../store'
import { Chip, KeyHints } from '../ui/labels'
import type { Rect } from './camera'
import { DiffChips } from './DiffChips'
import { AudioStrip } from './studio/AudioStrip'
import { lookGestures, lookTransform, WHOLE, type Look } from './look'

/** How many pictures are compared at once. */
const PER_PAGE = 4
const FLIGHT_MS = 420
const GAP = 24
const SIDE = 72
const TOP = 72
/** Room below the pictures for their names and hearts, and the pager. */
const BOTTOM = 150

/** A picture compared, by its node: the result it shows, or its result `result`. */
export interface Compared {
  node: string
  result?: number
}

/**
 * The result picture `p` alone compares the one it shows with: the one before it, or the one after its first; undefined
 * for a picture with one result.
 */
export function otherResult(p: { results: readonly unknown[]; current: number }): number | undefined {
  if (p.current > 0) return p.current - 1
  return p.results.length > 1 ? 1 : undefined
}

interface Props {
  store: Store
  items: Compared[]
  /** Where each picture is on screen now, to fly from and back to. */
  from(id: string): Rect | null
  viewport: { w: number; h: number }
  /** Called once the pictures are back in their places, with the one to open in its focus view, if one was asked for. */
  onClose(focus?: string): void
}

/** A pause that comes before playback starts interrupts play(); that is the pause wanted, not a failure. */
function interrupted(error: unknown) {
  if (!(error instanceof DOMException && error.name === 'AbortError')) throw error
}

export function CompareView({ store, items, from, viewport, onClose }: Props) {
  const doc = useStore(store, (s) => s.doc)
  const backend = useStore(store, (s) => s.backend)
  const library = useStore(store, (s) => s.models.models)
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const [page, setPage] = useState(0)
  // One zoom for all: the slots have their pictures' shapes, so one look shows the same spot in each.
  const [look, setLook] = useState<Look>(WHOLE)
  // The picture under the pointer. React tells of no enter or leave as ← and → swap the pictures under it, so they clear
  // this, and `onPointerOver` tells of the one there now.
  const [hovered, setHovered] = useState<string | null>(null)
  const [leaving, setLeaving] = useState(false)
  // Each slot by its key, with the picture it flies from and back to.
  const slots = useRef(new Map<string, { el: HTMLDivElement; node: string }>())
  const pages = Math.ceil(items.length / PER_PAGE)
  const shown = items.slice(page * PER_PAGE, page * PER_PAGE + PER_PAGE).flatMap(({ node, result }) => {
    const p = readImage(doc.nodes[node])
    if (!p) return []
    // A result asked for by its index is that result as it was made, before any edit step; else what the card shows.
    const index = result ?? p.current
    const r = result === undefined ? shownResult(p) : p.results[result]
    const generated = result === undefined ? currentResult(p) : p.results[result]
    // What made the picture, so pictures of one recipe made with several models tell themselves apart.
    const made = generated?.made?.recipe
    const model = made && backend.models.find((m) => m.id === made.model)
    const by = model && backend.backends.find((b) => b.id === model.backend)
    return r
      ? [
          {
            key: result === undefined ? node : `${node} ${result}`,
            node,
            index,
            // Of results of one picture, which each is, and which it shows.
            nth: result === undefined ? undefined : { n: result + 1, current: result === p.current },
            name: cardTitle(doc, p),
            model: made && modelTitle(backend, library, made),
            // The tier only tells pictures apart where the model has more than one.
            tier: made && model && model.tiers.length > 1 ? tierName(made.tier, model) : undefined,
            by,
            asset: r.asset,
            video: kindOf(r) === 'video',
            audio: r.kind === 'audio' ? r : undefined,
            aspect: r.width / r.height,
            liked: !!p.results[index]?.liked,
            made: generated,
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
      const flights = [...slots.current.values()].flatMap(({ el, node }) => {
        const start = from(node)
        const box = el.getBoundingClientRect()
        if (!start || !box.width) return []
        const canvas = `translate(${start.x - box.x}px, ${start.y - box.y}px) scale(${start.w / box.width}, ${start.h / box.height})`
        const frames = [{ transform: canvas }, { transform: 'none' }]
        return [el.animate(back ? frames.reverse() : frames, { duration: ms, easing: 'cubic-bezier(.22,.8,.24,1)', fill: 'both' })]
      })
      // A faint trace of light along the pictures' edges while they travel.
      let frame = requestAnimationFrame(function shed() {
        for (const { el } of slots.current.values()) {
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

  const close = useCallback(
    (focus?: string) => {
      if (leaving) return
      setLeaving(true)
      setLook(WHOLE)
      void fly(true).then(() => onClose(focus))
    },
    [fly, leaving, onClose],
  )

  // The videos compared play and stop together, and the scrubber moves them all to one time; it follows the first.
  const videos = useRef(new Map<string, HTMLVideoElement>())
  const [playing, setPlaying] = useState(true)
  const [time, setTime] = useState(0)
  const [length, setLength] = useState(0)
  const lead = shown.find((s) => s.video)?.key
  const shownKey = shown.map((s) => s.key).join()
  useEffect(() => {
    for (const v of videos.current.values()) {
      if (playing) v.play().catch(interrupted)
      else v.pause()
    }
  }, [playing, shownKey])
  const seek = (at: number) => {
    for (const v of videos.current.values()) v.currentTime = Math.min(at, v.duration || at)
    setTime(at)
  }

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' && (e.target as HTMLElement | null)?.tagName === 'AUDIO') return
      if (e.key === 'Escape') {
        e.stopPropagation()
        close()
      } else if (e.key === 'ArrowRight' && page < pages - 1) {
        setPage(page + 1)
        setLook(WHOLE)
        setHovered(null)
      } else if (e.key === 'ArrowLeft' && page > 0) {
        setPage(page - 1)
        setLook(WHOLE)
        setHovered(null)
      } else if (e.key.toLowerCase() === 'l' && hovered && mayEdit) {
        const s = shown.find((x) => x.key === hovered)
        if (s) void act.likeResult(store, s.node, s.index, !s.liked)
      } else if (e.key === 'Enter' && hovered) {
        const item = shown.find((x) => x.key === hovered)
        if (item && !item.audio) close(item.node)
      } else if (e.key === '0') setLook(WHOLE)
      else return
      e.preventDefault()
    }
    window.addEventListener('keydown', key, true)
    return () => window.removeEventListener('keydown', key, true)
  }, [close, hovered, mayEdit, page, pages, shown, store])

  // The share of a slot the pointer is at is the same share of every slot, so one look serves them all.
  const gestures = lookGestures(setLook)

  return (
    <div className={`compare${leaving ? ' leaving' : ''}`} role="dialog" aria-label="对比">
      {!leaving && <FocusBack onClick={() => close()} />}
      {shown.map((s, i) => {
        const rect = places[i]!
        const style = { left: rect.x, top: rect.y, width: rect.w, height: rect.h } as CSSProperties
        const inner = { transform: lookTransform(look, rect.w, rect.h) } as CSSProperties
        return (
          <div key={s.key} className="compare-item" onPointerOver={() => setHovered(s.key)} onPointerLeave={() => setHovered(null)}>
            <div
              ref={(el) => {
                if (el) slots.current.set(s.key, { el, node: s.node })
                else slots.current.delete(s.key)
              }}
              className="compare-slot"
              style={style}
              {...(!s.audio && gestures)}
            >
              {s.audio ? (
                <AudioStrip key={s.asset} media={s.audio} name={s.name} />
              ) : s.video ? (
                <video
                  ref={(el) => {
                    if (el) videos.current.set(s.key, el)
                    else videos.current.delete(s.key)
                  }}
                  src={assetUrl(s.asset)}
                  aria-label={s.name}
                  style={inner}
                  muted
                  loop
                  playsInline
                  {...(s.key === lead && {
                    onLoadedMetadata: (e) => setLength(e.currentTarget.duration),
                    onTimeUpdate: (e) => setTime(e.currentTarget.currentTime),
                  })}
                />
              ) : (
                <img src={assetUrl(s.asset)} alt={s.name} draggable={false} style={inner} />
              )}
            </div>
            <div className="compare-label" style={{ left: rect.x, top: rect.y + rect.h + 14, width: rect.w }}>
              <div className="compare-line">
                <span className="compare-name">{s.name}</span>
                {s.nth && (
                  <Chip
                    {...(s.nth.current && { icon: <Check /> })}
                  >{`第 ${s.nth.n} ${s.audio || s.video ? '段' : '张'}${s.nth.current ? '，当前' : ''}`}</Chip>
                )}
                {s.model && (
                  <Chip icon={<Models />} tip={s.model}>
                    <span className="compare-model">{s.model}</span>
                  </Chip>
                )}
                {s.tier && <Chip>{s.tier}</Chip>}
                {s.by && <Chip icon={s.by.machine ? <Machine /> : s.by.cloud ? <Globe /> : <Monitor />}>{s.by.name}</Chip>}
                {mayEdit && (
                  <IconButton
                    small
                    label={s.liked ? '取消喜欢 L' : '喜欢 L'}
                    onClick={() => void act.likeResult(store, s.node, s.index, !s.liked)}
                  >
                    <Heart filled={s.liked} />
                  </IconButton>
                )}
                {!s.audio && (
                  <button className="compare-focus" onClick={() => close(s.node)}>
                    聚焦
                    <kbd>↵</kbd>
                  </button>
                )}
              </div>
              {/* The first's row is empty, and there, so every caption's facts and differences sit at one height. */}
              <div className="compare-diffs">{i > 0 && <DiffChips store={store} doc={doc} then={s.made} now={shown[0]?.made} />}</div>
            </div>
          </div>
        )
      })}
      <div className="compare-foot">
        {lead && (
          <span className="compare-play">
            <IconButton small label={playing ? '暂停' : '播放'} onClick={() => setPlaying(!playing)}>
              <Play playing={playing} />
            </IconButton>
            <input
              type="range"
              aria-label="播放位置"
              min={0}
              max={length}
              step="any"
              value={time}
              onChange={(e) => seek(Number(e.target.value))}
            />
          </span>
        )}
        {look.scale > 1 && (
          <span className="compare-zoom">
            {Math.round(look.scale * 100)}%
            <button className="pill" onClick={() => setLook(WHOLE)}>
              复原
              <kbd>0</kbd>
            </button>
          </span>
        )}
        {pages > 1 && (
          <span className="compare-pager">
            <button aria-label="上一组 ←" disabled={page === 0} onClick={() => (setPage(page - 1), setLook(WHOLE))}>
              ‹
            </button>
            {page * PER_PAGE + 1}–{page * PER_PAGE + shown.length} / {items.length}
            <button aria-label="下一组 →" disabled={page >= pages - 1} onClick={() => (setPage(page + 1), setLook(WHOLE))}>
              ›
            </button>
          </span>
        )}
        <KeyHints
          keys={[
            ...(shown.some((s) => !s.audio)
              ? ([
                  ['滚轮', '同步缩放'],
                  ['拖动', '同步平移'],
                  ['双击', '复原'],
                ] as const)
              : []),
            ...(pages > 1 ? [['← →', '翻页'] as const] : []),
            ...(mayEdit ? [['L', '喜欢'] as const] : []),
            ...(shown.some((s) => !s.audio) ? [['↵', '聚焦'] as const] : []),
            ['Esc', '回到画布'],
          ]}
        />
      </div>
    </div>
  )
}
