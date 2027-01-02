/**
 * Reviewing a stack (review.ts): the pictures leave their places on the canvas and become one large result, while the
 * canvas steps back. In the grid the stack fans out into every result, and back into the one chosen. Escape sends it
 * back to its place. Stepping through the results slides them along a strip the way the key points, the next one in as
 * the one shown goes out. The wheel looks closer into the one shown. The result each picture shows is marked 当前, apart
 * from the one the keys are on. The keys are the canvas's own, in the `review` context; the buttons here run the same
 * commands, and a page that may not edit has no like or pick.
 */
import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { assetUrl, thumbUrl } from '@picreation/kernel/shared/api'
import { canStartFromPicture, shownResult, takes, titleAt, type GenerationRecord, type ImageParams } from '@picreation/kernel/shared/image'
import { kindOf, stillOf } from '@picreation/kernel/shared/media'
import { steppedWidth } from '@picreation/kernel/shared/thumbs'
import { FocusBack } from '../chrome/Header'
import * as act from '../actions'
import { fixedSeed } from '../actions/image'
import { ArrowBack, ArrowForward, Check, Export, Grid, Heart, IconButton, LikedOnly, Plus, Recipe, Trash } from '../icons'
import { modelTitle, pickTier } from '../labels'
import { duration } from '../motion'
import { useKeyOf } from '../registry'
import { sparkleOutline } from '../sparkle'
import { Chip, KeyHints, Unavailable } from '../ui/labels'
import { holds, useStore, type Store } from '../store'
import type { Rect } from './camera'
import { lookGestures, lookTransform, WHOLE, type Look } from './look'
import { AudioStrip } from './studio/AudioStrip'
import { StudioButton } from './studio/Studio'
import { currentOf, keyOf, pickable, shownOf, stepStrip, type OnStrip, type Review, type ReviewItem, type Step, type Strip } from './review'

const FLIGHT_MS = 420
/** Shorter than a flight, so going through many results by key is not slowed. */
const STEP_MS = 260
const EASING = 'cubic-bezier(.22,.8,.24,1)'
const GAP = 16
const SIDE = 72
const TOP = 56
/** Room below the pictures for the name, the prompt, the buttons and the hint. */
const BOTTOM = 178

/** What the review's buttons and keys do; the canvas makes them, over its review state. */
export interface ReviewCommands {
  close(): void
  next(): void
  previous(): void
  grid(): void
  like(): void
  likedOnly(): void
  pick(): void
  export(): void
  show(item: ReviewItem): void
  /** 删除这张: removes the result the keys are on from its picture. */
  remove(): void
  /** 做同款: back on the canvas, a new picture with the settings of the result the keys are on. */
  same(seed?: 'fixed'): void
  /** 用作参考: back on the canvas, that result shown on its picture, and a new picture with it as the reference. */
  reference(): void
}

interface Props {
  store: Store
  review: Review
  pictures(id: string): ImageParams | undefined
  commands: ReviewCommands
  /** Where each picture is on screen now, to fly from and back to. */
  from(id: string): Rect | null
  viewport: { w: number; h: number }
  /** Where leaving goes back to: 画布, or 编辑 when review was opened from a picture's page. */
  back: string
  /** Called once the pictures are back in their places. */
  onClosed(): void
}

/** How far `element` is moved along now, as a slide has it. */
function offsetOf(element: HTMLElement) {
  const transform = getComputedStyle(element).transform
  return transform === 'none' ? 0 : new DOMMatrixReadOnly(transform).m41
}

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

/** A button that says what it does, its key, if it has one, in its tip; `primary` for what review is for. */
function TextButton({
  label,
  keys,
  about,
  primary,
  disabled,
  onClick,
  children,
}: {
  label: string
  keys?: string
  about?: string
  primary?: boolean
  disabled: boolean
  onClick(): void
  children?: ReactNode
}) {
  const tip = keys ? `${label} ${keys}` : label
  return (
    <button
      className={`pill review-text${primary ? ' primary' : ''}`}
      aria-label={tip}
      aria-description={about}
      data-tip={about ?? tip}
      disabled={disabled}
      onClick={onClick}
    >
      {children}
      {label}
    </button>
  )
}

/**
 * The settings a result was made with that tell results apart at a glance, a chip each: its model, size, 质量 where its
 * model has more than one (`pickTier`), steps where the model takes them and seed, which a platform that draws its own
 * tells none of.
 */
function MadeChips({ store, made }: { store: Store; made: GenerationRecord }) {
  const backend = useStore(store, (s) => s.backend)
  const library = useStore(store, (s) => s.models.models)
  const { recipe } = made
  const tier = pickTier(backend, recipe)
  return (
    <>
      <Chip>{modelTitle(backend, library, recipe)}</Chip>
      {recipe.output === 'audio' ? (
        <Chip>声音</Chip>
      ) : (
        <Chip>
          {recipe.width} × {recipe.height}
        </Chip>
      )}
      {tier && <Chip>{tier}</Chip>}
      {takes(backend, recipe).steps && <Chip>步数 {recipe.steps}</Chip>}
      {made.seed !== undefined && <Chip>种子 {made.seed}</Chip>}
    </>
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

export function ReviewView({ store, review, pictures, commands, from, viewport, back, onClosed }: Props) {
  const key = useKeyOf(store)
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const backend = useStore(store, (s) => s.backend)
  const doc = useStore(store, (s) => s.doc)
  const shown = shownOf(review, pictures)
  const current = currentOf(review, pictures)
  const ms = duration('glide', STEP_MS)
  const room = { x: SIDE, y: TOP, w: viewport.w - 2 * SIDE, h: viewport.h - TOP - BOTTOM }
  const drawn = (item: ReviewItem) => {
    const p = pictures(item.node)
    const made = p?.results[item.result]
    // The result the picture shows is drawn as the canvas draws it, after its edit steps.
    const r = p && made && (item.result === p.current ? shownResult(p) : made)
    return p && made && r
      ? { name: titleAt(doc, item.node) ?? p.name, r, liked: !!made.liked, made: made.made, current: item.result === p.current }
      : null
  }
  const laid = (item: ReviewItem): Rect => {
    const d = drawn(item)
    return d ? fit(d.r.width / d.r.height, room) : room
  }

  // The strip a step slides: the result shown and those it left behind, until the strip settles. Each step is a new
  // `slid`, how far the strip moved under the results, which the strip makes up for and then slides back home. The grid
  // ends the strip, as does a result shown other than by a step; without motion a step simply shows the next result.
  const [run, setRun] = useState<{ seen: Step | null; strip: Strip | null; slid: { shift: number; toward: 1 | -1 } | null }>({
    seen: review.stepped,
    strip: null,
    slid: null,
  })
  const step = review.stepped
  if (step !== run.seen) {
    if (step && current && ms && !review.grid && keyOf(step.from) !== keyOf(current)) {
      const was = run.strip && keyOf(run.strip.shown.item) === keyOf(step.from) ? run.strip : null
      const next = stepStrip(
        was ?? { shown: { key: keyOf(step.from), item: step.from, offset: 0 }, trail: [] },
        current,
        step.toward,
        laid,
        viewport.w,
      )
      setRun({ seen: step, strip: { shown: next.shown, trail: next.trail }, slid: { shift: next.shift, toward: step.toward } })
    } else setRun({ ...run, seen: step, strip: null })
  } else if (run.strip && !review.leaving && (review.grid || !current || keyOf(run.strip.shown.item) !== keyOf(current)))
    setRun({ ...run, strip: null })
  const strip = run.strip
  const onStrip: OnStrip[] = review.grid
    ? shown.map((item) => ({ key: keyOf(item), item, offset: 0 }))
    : strip
      ? [strip.shown, ...strip.trail]
      : [current ?? []].flat().map((item) => ({ key: keyOf(item), item, offset: 0 }))
  const entries = onStrip.flatMap((e) => [drawn(e.item) ?? []].flat().map((d) => ({ ...e, ...d })))
  const aspects = entries.map((e) => e.r.width / e.r.height)
  const rects = review.grid
    ? gridOf(aspects, room)
    : entries.map((e, i) => {
        const home = fit(aspects[i]!, room)
        return { ...home, x: home.x + e.offset }
      })
  const places = new Map(entries.map((e, i) => [e.key, rects[i]!]))
  /** The element of the result shown, which may be a later copy of it on the strip. */
  const currentKey = review.grid ? current && keyOf(current) : entries[0]?.key

  const slots = useRef(new Map<string, HTMLDivElement>())
  /**
   * Where each slot was laid out last, the shown one also under its result's own key, which was the shown one, the layout
   * but for the results left behind on the strip, and the step: what the next layout moves from, and whether it moves.
   */
  const last = useRef<{ places: Map<string, Rect>; current: string | undefined; fixed: string; slid: unknown } | null>(null)
  const layout = JSON.stringify([...places])
  const behind = new Set(strip?.trail.map((e) => e.key))
  const fixed = JSON.stringify([...places].filter(([k]) => !behind.has(k)))
  const stripEl = useRef<HTMLDivElement>(null)

  // A step slides the strip from where the step left it back home, bringing the result stepped to into its place. Taken
  // while the strip still moves, it goes on from where the strip is, so nothing on it jumps.
  useLayoutEffect(() => {
    const element = stripEl.current
    const slid = run.slid
    if (!element || !slid) return
    const start = offsetOf(element) - slid.shift
    for (const a of element.getAnimations()) a.cancel()
    const slide = element.animate([{ transform: `translateX(${start}px)` }, { transform: 'none' }], { duration: ms, easing: EASING })
    const keep = (kept: (e: OnStrip) => boolean) =>
      setRun((r) => {
        if (r.slid !== slid || !r.strip) return r
        const trail = r.strip.trail.filter(kept)
        return trail.length === r.strip.trail.length ? r : { ...r, strip: { ...r.strip, trail } }
      })
    slide.onfinish = () => keep(() => false)
    // The strip only moves against the way the key points, so what lies past that edge as it starts never shows again.
    const gone = (e: OnStrip) => {
      const at = laid(e.item)
      const x = at.x + e.offset + start
      return slid.toward > 0 ? x + at.w <= 0 : x >= viewport.w
    }
    if (run.strip?.trail.some(gone)) keep((e) => !gone(e))
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the strip slides once for each step
  }, [run.slid])

  // Every other change of layout moves each picture on from where it shows: in from the canvas when review opens, out of
  // the shown one when the grid fans out, into its place when one is chosen. A strip that still slides stops where it is.
  useLayoutEffect(() => {
    if (review.leaving) return
    const before = last.current
    const flown = new Map(places)
    const home = currentKey && places.get(currentKey)
    if (current && home) flown.set(keyOf(current), home)
    last.current = { places: flown, current: currentKey, fixed, slid: run.slid }
    if (before && (before.slid !== run.slid || before.fixed === fixed)) return
    const element = stripEl.current
    const stops = element && !strip?.trail.length
    const drift = stops ? offsetOf(element) : 0
    if (stops) for (const a of element.getAnimations()) a.cancel()
    const ms = duration('glide', FLIGHT_MS)
    const flights = [...slots.current].flatMap(([key, el]) => {
      const end = places.get(key)
      const was = before && (before.places.get(key) ?? (before.current && before.places.get(before.current)))
      const start = before ? was && { ...was, x: was.x + drift } : from(key.slice(0, key.lastIndexOf(':')))
      if (!end || !start || (start.x === end.x && start.y === end.y && start.w === end.w)) return []
      return [el.animate([{ transform: over(start, end) }, { transform: 'none' }], { duration: ms, easing: EASING, fill: 'backwards' })]
    })
    if (!before) void trace(slots.current.values(), flights)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `layout` is what `places` is, by value
  }, [layout, review.leaving, run.slid])

  // Back to the canvas from where each picture shows, the results still on a sliding strip too.
  useLayoutEffect(() => {
    if (!review.leaving) return
    const element = stripEl.current
    const drift = element ? offsetOf(element) : 0
    for (const a of element?.getAnimations() ?? []) a.cancel()
    const ms = duration('glide', FLIGHT_MS)
    const flights = [...slots.current].flatMap(([key, el]) => {
      const end = places.get(key)
      const start = from(key.slice(0, key.lastIndexOf(':')))
      if (!end || !start) return []
      const keyframes = [{ transform: over({ ...end, x: end.x + drift }, end) }, { transform: over(start, end) }]
      return [el.animate(keyframes, { duration: ms, easing: EASING, fill: 'forwards' })]
    })
    void trace(slots.current.values(), flights).then(onClosed)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the pictures fly back once, when review is left
  }, [review.leaving])

  const shownLiked = !!(current && pictures(current.node)?.results[current.result]?.liked)
  const shownPicture = current && pictures(current.node)
  const removable = !!current && !!shownPicture && act.removable(shownPicture, current.result)
  const medium = current && shownPicture?.results[current.result]?.kind
  const unit = medium === 'video' || medium === 'audio' ? '段' : '张'
  const picks = pickable(review, pictures)
  // The result its picture already shows is a state to read, not a button that does nothing.
  const isCurrent = !!current && pictures(current.node)?.current === current.result
  const one = !review.grid ? entries[0] : undefined
  const at = current ? shown.findIndex((i) => keyOf(i) === keyOf(current)) + 1 : 0
  // The footer names the result the keys are on: the one shown, or in the grid the one marked.
  const named = one ?? (current && drawn(current))
  const prompt = named?.made?.recipe.prompt.trim()
  const copy =
    mayEdit && named && current && shownPicture?.recipe && kindOf(named.r) === 'image' && !named.made?.recipe.creation?.studio
      ? fixedSeed(store.state, named.made, named.r.asset !== shownPicture.results[current.result]?.asset)
      : null
  const exported = review.grid ? shown.length : 1

  // A closer look into the result shown, which the next one shown starts without.
  const [look, setLook] = useState<{ key: string | undefined; look: Look }>({ key: undefined, look: WHOLE })
  const zoom = one && look.key === one.key ? look.look : WHOLE
  const gestures = lookGestures((to) => setLook((l) => ({ key: one?.key, look: to(l.key === one?.key ? l.look : WHOLE) })))

  return (
    <div className={`review${review.leaving ? ' leaving' : ''}${review.grid ? ' grid' : ''}`} role="dialog" aria-label="浏览结果">
      {!review.leaving && <FocusBack to={back} onClick={commands.close} />}
      <div ref={stripEl} className="review-strip">
        {entries.map((e, i) => {
          const rect = rects[i]!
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
              aria-label={`${e.name} 第 ${e.item.result + 1} ${kindOf(e.r) === 'image' ? '张' : '段'}`}
              onClick={review.grid ? () => commands.show(e.item) : undefined}
              {...(e === one && e.r.kind !== 'audio' && gestures)}
            >
              {e.r.kind === 'audio' ? (
                <AudioStrip key={e.r.asset} media={e.r} name={e.name} compact={e !== one} />
              ) : kindOf(e.r) === 'video' && !review.grid ? (
                <video
                  src={assetUrl(e.r.asset)}
                  aria-label={e.name}
                  style={e === one ? { transform: lookTransform(zoom, rect.w, rect.h) } : undefined}
                  autoPlay
                  muted
                  loop
                  playsInline
                />
              ) : still ? (
                <img
                  src={review.grid && width ? thumbUrl(still, width) : assetUrl(still)}
                  alt={e.name}
                  draggable={false}
                  style={e === one ? { transform: lookTransform(zoom, rect.w, rect.h) } : undefined}
                />
              ) : (
                <span className="thumb-empty" />
              )}
              {e.current && (
                <span className="review-current">
                  <Chip tone="accent">当前</Chip>
                </span>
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
      {entries.length === 0 && (
        <div className="review-empty">
          还没有喜欢的结果
          <button className="pill" onClick={commands.likedOnly}>
            显示全部
          </button>
        </div>
      )}
      {/* At the foot of the room, not of the result shown, so the buttons stay put as results of other shapes come. */}
      <div className="review-foot">
        <span className="review-label">
          {named && <span>{named.name}</span>}
          <span className="quiet-inline">
            {at} / {shown.length}
          </span>
          {named?.made && <MadeChips store={store} made={named.made} />}
        </span>
        {prompt && (
          <p className="review-prompt" data-tip={prompt}>
            {prompt}
          </p>
        )}
        <span className="review-actions">
          <IconButton label={`上一${unit} ${key('reviewPrevious')}`} disabled={shown.length < 2} onClick={commands.previous}>
            <ArrowBack />
          </IconButton>
          <IconButton label={`下一${unit} ${key('reviewNext')}`} disabled={shown.length < 2} onClick={commands.next}>
            <ArrowForward />
          </IconButton>
          {mayEdit && (
            <IconButton label={`${shownLiked ? '取消喜欢' : '喜欢'} ${key('reviewLike')}`} disabled={!current} onClick={commands.like}>
              <Heart filled={shownLiked} />
            </IconButton>
          )}
          <TextButton
            label={exported > 1 ? `导出 ${exported} ${entries.some((e) => e.r.kind === 'audio') ? '项' : '张'}` : `导出这${unit}`}
            keys={key('reviewExport')}
            disabled={!current}
            onClick={commands.export}
          >
            <Export />
          </TextButton>
          {mayEdit && (
            <IconButton
              label={removable || !current ? `删除这${unit} ${key('reviewRemove')}` : `只剩一${unit}结果，不能单独删除`}
              disabled={!removable}
              onClick={commands.remove}
            >
              <Trash />
            </IconButton>
          )}
          {mayEdit && current && <StudioButton store={store} id={current.node} result={current.result} />}
          {mayEdit && (
            <TextButton label="做同款" disabled={!shownPicture?.recipe} onClick={() => commands.same()}>
              <Recipe />
            </TextButton>
          )}
          {copy &&
            (copy.seed === null ? (
              <Unavailable look="pill review-text" reason="unsupported" why={copy.hint}>
                {copy.label}
              </Unavailable>
            ) : (
              <TextButton label={copy.label} about={copy.hint} disabled={false} onClick={() => commands.same('fixed')} />
            ))}
          {mayEdit && named && kindOf(named.r) === 'image' && canStartFromPicture(backend, 'image') && (
            <TextButton label="用作参考" disabled={!current} onClick={commands.reference}>
              <Plus />
            </TextButton>
          )}
          {mayEdit && (
            <span className="review-pick">
              {isCurrent ? (
                <Chip icon={<Check />}>当前</Chip>
              ) : (
                <TextButton label="设为当前" keys={key('reviewPick')} primary disabled={!picks} onClick={commands.pick} />
              )}
            </span>
          )}
          <hr />
          <IconButton label={`只看喜欢的 ${key('reviewLikedOnly')}`} pressed={review.likedOnly} onClick={commands.likedOnly}>
            <LikedOnly filled={review.likedOnly} />
          </IconButton>
          <IconButton label={`网格 ${key('reviewGrid')}`} pressed={review.grid} onClick={commands.grid}>
            <Grid />
          </IconButton>
        </span>
        <KeyHints
          className="review-hint"
          keys={[
            [`${key('reviewPrevious')} ${key('reviewNext')}`, '切换'],
            ...(mayEdit && picks ? [[key('reviewPick'), '设为当前'] as const] : []),
            [key('escape'), `回到${back}`],
          ]}
        />
      </div>
    </div>
  )
}
