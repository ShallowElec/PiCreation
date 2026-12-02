/**
 * Reviewing a stack (review.ts): the pictures leave their places on the canvas and become one large result, while the
 * canvas steps back. In the grid the stack fans out into every result, and back into the one chosen. Escape sends it
 * back to its place. Stepping through the results slides them along a strip the way the key points, the next one in as
 * the one shown goes out. The keys are the canvas's own, in the `review` context; the buttons here run the same commands.
 */
import { useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { assetUrl, thumbUrl } from '@picreation/kernel/shared/api'
import { kindOf, shownResult, stillOf, type ImageParams } from '@picreation/kernel/shared/image'
import { steppedWidth } from '@picreation/kernel/shared/thumbs'
import { ArrowBack, ArrowForward, Export, Eye, Heart, IconButton, Pick, Stack, Tidy } from '../icons'
import { duration } from '../motion'
import { useKeyOf } from '../registry'
import { sparkleOutline } from '../sparkle'
import type { Store } from '../store'
import type { Rect } from './camera'
import { currentOf, shownOf, stripTravel, type Review, type ReviewItem, type Step } from './review'

const FLIGHT_MS = 420
/** Shorter than a flight, so going through many results by key is not slowed. */
const STEP_MS = 260
const EASING = 'cubic-bezier(.22,.8,.24,1)'
const GAP = 16
const SIDE = 72
const TOP = 56
/** Room below the pictures for the name, the buttons and the hint. */
const BOTTOM = 150

/** What the review's buttons and keys do; the canvas makes them, over its review state. */
export interface ReviewCommands {
  next(): void
  previous(): void
  grid(): void
  like(): void
  likedOnly(): void
  pick(): void
  export(): void
  show(item: ReviewItem): void
}

interface Props {
  store: Store
  review: Review
  pictures(id: string): ImageParams | undefined
  commands: ReviewCommands
  /** Where each picture is on screen now, to fly from and back to. */
  from(id: string): Rect | null
  viewport: { w: number; h: number }
  /** Called once the pictures are back in their places. */
  onClosed(): void
}

const keyOf = (i: ReviewItem) => `${i.node}:${i.result}`

/** The transform that puts a box laid out at `end` over `start`. */
const over = (start: Rect, end: Rect) =>
  `translate(${start.x - end.x}px, ${start.y - end.y}px) scale(${start.w / end.w}, ${start.h / end.h})`

/** A box of shape `aspect` (width over height), as large as fits in `room`, centred in it. */
function fit(aspect: number, room: Rect): Rect {
  const w = Math.min(room.w, room.h * aspect)
  const h = w / aspect
  return { x: room.x + (room.w - w) / 2, y: room.y + (room.h - h) / 2, w, h }
}

/** Cells for `aspects` in `room`, in rows, with as many columns as makes the cells largest. */
function gridOf(aspects: number[], room: Rect): Rect[] {
  const n = aspects.length
  const shape = Math.max(...aspects, 0.1)
  let best = { columns: 1, size: 0 }
  for (let columns = 1; columns <= n; columns++) {
    const rows = Math.ceil(n / columns)
    const size = Math.min((room.w - GAP * (columns - 1)) / columns / shape, (room.h - GAP * (rows - 1)) / rows)
    if (size > best.size) best = { columns, size }
  }
  const { columns, size } = best
  const rows = Math.ceil(n / columns)
  const cell = { w: size * shape, h: size }
  const left = room.x + (room.w - (cell.w * columns + GAP * (columns - 1))) / 2
  const top = room.y + (room.h - (cell.h * rows + GAP * (rows - 1))) / 2
  return aspects.map((aspect, i) =>
    fit(aspect, { x: left + (i % columns) * (cell.w + GAP), y: top + Math.floor(i / columns) * (cell.h + GAP), ...cell }),
  )
}

/** A faint trace of light along the flying pictures' edges until `flights` land. */
function trace(elements: Iterable<HTMLElement>, flights: Animation[]) {
  const all = [...elements]
  let frame = requestAnimationFrame(function shed() {
    for (const el of all) {
      const b = el.getBoundingClientRect()
      sparkleOutline({ x: b.x, y: b.y, w: b.width, h: b.height }, 1)
    }
    if (flights.some((f) => f.playState === 'running')) frame = requestAnimationFrame(shed)
  })
  return Promise.allSettled(flights.map((f) => f.finished)).finally(() => cancelAnimationFrame(frame))
}

export function ReviewView({ store, review, pictures, commands, from, viewport, onClosed }: Props) {
  const key = useKeyOf(store)
  const shown = shownOf(review, pictures)
  const current = currentOf(review, pictures)
  const currentKey = current && keyOf(current)
  const ms = duration('glide', STEP_MS)
  // The step the strip slides for, until it settles. Anything but a step that changes what shows ends the slide, as
  // does the grid; without motion a step simply shows the next result.
  const [seen, setSeen] = useState(review.stepped)
  const [slide, setSlide] = useState<{ step: Step; to: string } | null>(null)
  if (review.stepped !== seen) {
    setSeen(review.stepped)
    setSlide(review.stepped && currentKey && ms ? { step: review.stepped, to: currentKey } : null)
  }
  const step =
    slide && slide.to === currentKey && keyOf(slide.step.from) !== currentKey && !review.grid && !review.leaving ? slide.step : null
  const entries = (review.grid ? shown : [current ?? [], step?.from ?? []].flat()).flatMap((item) => {
    const p = pictures(item.node)
    const made = p?.results[item.result]
    // The result the picture shows is drawn as the canvas draws it, after its edit steps.
    const r = p && made && (item.result === p.current ? shownResult(p) : made)
    return p && made && r ? [{ item, key: keyOf(item), name: p.name, r, liked: !!made.liked, seed: made.made?.seed }] : []
  })
  const room = { x: SIDE, y: TOP, w: viewport.w - 2 * SIDE, h: viewport.h - TOP - BOTTOM }
  const aspects = entries.map((e) => e.r.width / e.r.height)
  const rects = review.grid ? gridOf(aspects, room) : aspects.map((a) => fit(a, room))
  // The result left behind lies one travel back along the strip from where it was shown; it is no place of its own.
  const behind = step && entries[1]?.item === step.from ? entries[1].key : undefined
  const back = step && behind ? -step.toward * stripTravel(step.toward, rects[1]!, rects[0]!, viewport.w) : 0
  const places = new Map(entries.flatMap((e, i) => (e.key === behind ? [] : [[e.key, rects[i]!] as const])))

  const slots = useRef(new Map<string, HTMLDivElement>())
  /** Where each slot was laid out last, and which was the shown one: what the next layout moves from. */
  const last = useRef<{ places: Map<string, Rect>; current: string | undefined } | null>(null)
  const layout = JSON.stringify([...places])
  const strip = useRef<HTMLDivElement>(null)

  // A step slides the strip from one travel aside back home, bringing the result stepped to into its place. A step taken
  // while the strip still moves goes on from where the strip is, so the result that was shown never jumps.
  useLayoutEffect(() => {
    const element = strip.current
    if (!element) return
    if (!step) {
      for (const a of element.getAnimations()) a.finish()
      return
    }
    const moving = getComputedStyle(element).transform
    const at = moving === 'none' ? 0 : new DOMMatrixReadOnly(moving).m41
    for (const a of element.getAnimations()) a.cancel()
    const slid = element.animate([{ transform: `translateX(${at - back}px)` }, { transform: 'none' }], {
      duration: ms,
      easing: EASING,
    })
    slid.onfinish = () => setSlide(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `back` and `ms` are what they were when the step was taken
  }, [step])

  // Every other change of layout moves each picture on from where it was: in from the canvas when review opens, out of
  // the shown one when the grid fans out, into its place when one is chosen.
  useLayoutEffect(() => {
    if (review.leaving) return
    const before = last.current
    last.current = { places, current: currentKey }
    if (step) return
    const ms = duration('glide', FLIGHT_MS)
    const flights = [...slots.current].flatMap(([key, el]) => {
      const end = places.get(key)
      const node = key.slice(0, key.lastIndexOf(':'))
      const start = before ? (before.places.get(key) ?? (before.current && before.places.get(before.current))) : from(node)
      if (!end || !start || (start.x === end.x && start.y === end.y && start.w === end.w)) return []
      return [el.animate([{ transform: over(start, end) }, { transform: 'none' }], { duration: ms, easing: EASING, fill: 'backwards' })]
    })
    if (!before) void trace(slots.current.values(), flights)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `layout` is what `places` is, by value
  }, [layout, review.leaving])

  useLayoutEffect(() => {
    if (!review.leaving) return
    const ms = duration('glide', FLIGHT_MS)
    const flights = [...slots.current].flatMap(([key, el]) => {
      const end = places.get(key)
      const start = from(key.slice(0, key.lastIndexOf(':')))
      if (!end || !start) return []
      return [el.animate([{ transform: 'none' }, { transform: over(start, end) }], { duration: ms, easing: EASING, fill: 'forwards' })]
    })
    void trace(slots.current.values(), flights).then(onClosed)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the pictures fly back once, when review is left
  }, [review.leaving])

  const shownLiked = !!(current && pictures(current.node)?.results[current.result]?.liked)
  const one = !review.grid ? entries[0] : undefined
  const place = one && places.get(one.key)
  const at = current ? shown.findIndex((i) => keyOf(i) === currentKey) + 1 : 0

  return (
    <div className={`review${review.leaving ? ' leaving' : ''}${review.grid ? ' grid' : ''}`} role="dialog" aria-label="检阅">
      <div ref={strip} className="review-strip">
        {entries.map((e, i) => {
          const laid = rects[i]!
          const rect = e.key === behind ? { ...laid, x: laid.x + back } : laid
          const style = { left: rect.x, top: rect.y, width: rect.w, height: rect.h } as CSSProperties
          const still = stillOf(e.r)
          const width = steppedWidth(rect.w, devicePixelRatio)
          return (
            <div
              key={e.key}
              ref={(el) => {
                if (el) slots.current.set(e.key, el)
                else slots.current.delete(e.key)
              }}
              className={`review-slot${review.grid && e.key === currentKey ? ' current' : ''}`}
              style={style}
              aria-label={`${e.name} 第 ${e.item.result + 1} 张`}
              onClick={review.grid ? () => commands.show(e.item) : undefined}
            >
              {kindOf(e.r) === 'video' && !review.grid ? (
                <video src={assetUrl(e.r.asset)} aria-label={e.name} autoPlay muted loop playsInline />
              ) : still ? (
                <img src={review.grid && width ? thumbUrl(still, width) : assetUrl(still)} alt={e.name} draggable={false} />
              ) : (
                <span className="thumb-empty" />
              )}
              {review.grid && e.liked && (
                <span className="review-liked" aria-label="喜欢">
                  <Heart filled />
                </span>
              )}
            </div>
          )
        })}
      </div>
      {entries.length === 0 && <p className="review-empty">还没有喜欢的结果，按 {key('reviewLikedOnly')} 显示全部</p>}
      <div className="review-foot" style={place ? { top: place.y + place.h + 16 } : undefined}>
        <span className="review-label">
          {one && <span>{one.name}</span>}
          <span className="quiet-inline">
            {at} / {shown.length}
            {one?.seed !== undefined && ` · 种子 ${one.seed}`}
          </span>
        </span>
        <span className="review-actions">
          <IconButton label={`上一张 ${key('reviewPrevious')}`} disabled={shown.length < 2} onClick={commands.previous}>
            <ArrowBack />
          </IconButton>
          <IconButton label={`下一张 ${key('reviewNext')}`} disabled={shown.length < 2} onClick={commands.next}>
            <ArrowForward />
          </IconButton>
          <IconButton label={`${shownLiked ? '取消喜欢' : '喜欢'} ${key('reviewLike')}`} disabled={!current} onClick={commands.like}>
            <Heart filled={shownLiked} />
          </IconButton>
          <IconButton label={`${review.likedOnly ? '显示全部' : '只看喜欢的'} ${key('reviewLikedOnly')}`} onClick={commands.likedOnly}>
            <Eye />
          </IconButton>
          <IconButton label={`${review.grid ? '单张' : '网格'} ${key('reviewGrid')}`} onClick={commands.grid}>
            {review.grid ? <Stack /> : <Tidy />}
          </IconButton>
          <IconButton label={`导出显示的结果 ${key('reviewExport')}`} disabled={!current} onClick={commands.export}>
            <Export />
          </IconButton>
          <IconButton label={`设为当前 ${key('reviewPick')}`} primary disabled={!current} onClick={commands.pick}>
            <Pick />
          </IconButton>
        </span>
        <span className="review-hint">
          {key('reviewPrevious')} {key('reviewNext')} 切换，{key('reviewPick')} 设为当前，{key('escape')} 返回画布
        </span>
      </div>
    </div>
  )
}
