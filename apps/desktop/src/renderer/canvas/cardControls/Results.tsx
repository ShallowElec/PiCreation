import { thumbUrl, type RunState } from '@picreation/kernel/shared/api'
import { readImage, shownResult, type ImageParams } from '@picreation/kernel/shared/image'
import { kindOf, stillOf } from '@picreation/kernel/shared/media'
import type { ShownPlaces } from '@picreation/kernel/shared/places'
import type { CSSProperties, ReactNode } from 'react'
import * as act from '../../actions'
import { Alert, Close, Heart } from '../../icons'
import { modelTitle } from '../../labels'
import { useKeyOf } from '../../registry'
import { lostJob, ordersAgain, useStore, type State, type Store } from '../../store'
import { ORDERS_AGAIN } from '../../ui/labels'
import { useAgainCosts, useFailure } from '../hooks/useCheck'
import { useDrawn } from '../prices'
import { againWords, WaitAgain } from '../RecipeBar'
import { paramsOpen } from '../params'
import { useResultPeek } from '../ResultPeek'
import { RunStatus } from '../RunStatus'
import { AudioStrip } from '../studio/AudioStrip'
import type { CardActions } from './run'

/** The most results the strip shows, the newest; 全部 reviews them all. */
const STRIP = 8
/**
 * The world px of the strip on a card: a result's thumbnail with the gap after it, the strip's inset from the media's
 * edges and its padding on both sides, and 全部 with a count of up to three digits.
 */
const THUMB = 46
const STRIP_PAD = 24
const ALL = 60
/** How many results the strip of a card `w` wide shows with 全部 still inside it. */
const stripRoom = (w: number): number => Math.max(1, Math.min(STRIP, Math.floor((w - STRIP_PAD - ALL) / THUMB)))
/**
 * The world px of what the foot of a card's media carries (`.card2d-over`): its inset from the media's top and bottom,
 * or from above a video's length and scrubber, and the gap between the strip and a failure's band; the strip's
 * thumbnails and its padding; and the band's one-line reason over a row of chips, its padding and the gap between the
 * two. Its CSS takes them from here (`OVER_STYLE`), so the room `stripFits` weighs is the room they take.
 */
const OVER = { inset: 8, video: 40, gap: 6, thumb: 30, thumbPad: 4, bandPad: 8, bandLine: 18, bandGap: 8, chip: 24 }
/** `OVER` as the custom properties `.card2d-over` and what it holds read: `--over-inset`, `--over-thumb-pad` and so on. */
export const OVER_STYLE = Object.fromEntries(
  Object.entries(OVER).map(([name, px]) => [`--over-${name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`, `${px}px`]),
) as CSSProperties
const STRIP_HEIGHT = OVER.thumb + 2 * OVER.thumbPad
const BAND_HEIGHT = 2 * OVER.bandPad + OVER.bandLine + OVER.bandGap + OVER.chip
/**
 * Whether the strip fits on media `h` tall above a failed run's band, if `failed`, which must show whole: on short
 * media, such as a panorama's or a video's, the strip gives way and the count says how many results there are. With
 * the band, the two may cover no more than half the media, so the picture still shows: on a landscape card they
 * covered nearly all of it.
 */
export const stripFits = (h: number, video: boolean, failed: boolean): boolean =>
  h - OVER.inset - (video ? OVER.video : OVER.inset) >= STRIP_HEIGHT + (failed ? OVER.gap + BAND_HEIGHT : 0) &&
  (!failed || STRIP_HEIGHT + OVER.gap + BAND_HEIGHT <= h / 2)

/**
 * The results of the one picture selected, newest last: a click shows one on the canvas, the × on one under the pointer
 * removes it (删除这张), 全部 reviews them all. On a card `w` wide, as many as fit beside 全部; the inspector's wraps.
 */
export function ResultsStrip({
  store,
  id,
  p,
  mayEdit,
  review,
  w,
}: {
  store: Store
  id: string
  p: ImageParams
  mayEdit: boolean
  review(): void
  w?: number
}) {
  // The result shown is shown as its edit steps made it, as the card shows it; the others have no edited version.
  const edited = shownResult(p)
  const start = Math.max(0, p.results.length - (w === undefined ? STRIP : stripRoom(w)))
  const shown = start ? p.results.slice(start) : p.results
  // A video's poster is a thumbnail, not a still to compare. The current image can be older than the strip.
  const pair = w === undefined && shown.length > 1 && edited && kindOf(edited) === 'image' && shown.every((r) => kindOf(r) === 'image')
  const peek = useResultPeek(p, pair ? edited : undefined)
  return (
    <div className="card2d-strip">
      {shown.map((r, at) => {
        const i = at + start
        const still = stillOf(i === p.current && edited ? edited : r)
        const unit = kindOf(r) === 'image' ? '张' : '段'
        return (
          <span key={r.asset + i} className="card2d-thumb">
            <button
              {...peek.button(i)}
              data-result={pair ? i + 1 : undefined}
              className={i === p.current ? 'current' : i === peek.index ? 'peeking' : undefined}
              aria-current={(pair && i === p.current) || undefined}
              disabled={!mayEdit}
              aria-label={`第 ${i + 1} ${unit}${r.liked ? '，喜欢' : ''}`}
              onClick={() => {
                peek.dismiss()
                void act.setCurrent(store, id, i)
              }}
            >
              {r.kind === 'audio' ? (
                <AudioStrip media={r} name={p.name} compact />
              ) : still ? (
                <img src={thumbUrl(still)} alt="" draggable={false} />
              ) : (
                <span className="thumb-empty" />
              )}
              {r.liked && <Heart filled />}
            </button>
            {mayEdit && act.removable(p, i) && (
              <button
                className="card2d-thumb-remove"
                aria-label={`删除第 ${i + 1} ${unit}`}
                data-tip={`删除这${unit}`}
                onClick={() => void act.removeResult(store, id, r.asset, r.made?.at)}
              >
                <Close />
              </button>
            )}
          </span>
        )
      })}
      <button className="card2d-all" aria-label={`浏览全部 ${p.results.length} 个结果`} onClick={review}>
        全部 {p.results.length}
      </button>
      {peek.pane}
    </div>
  )
}

/** The heart on the picture under the pointer, which likes it or takes the like back. */
export function LikeButton({ store, id, liked }: { store: Store; id: string; liked: boolean }) {
  const key = useKeyOf(store)
  return (
    <button
      className={`card2d-like${liked ? ' on' : ''}`}
      aria-label={`${liked ? '取消喜欢' : '喜欢'} ${key('like')}`}
      onClick={() => void act.like(store, [id], !liked)}
    >
      <Heart filled={liked} />
    </button>
  )
}

/** The name of picture `id`'s model as the 模型库 shows it, for a message that sends the person there. */
export const modelNameOf = (state: State, id: string): string | undefined => {
  const recipe = readImage(state.doc.nodes[id])?.recipe
  return recipe ? modelTitle(state.backend, state.models.models, recipe) : undefined
}

/**
 * A failed run: why, in a sentence that names the edit step it stopped on, which a click opens the inspector at the
 * run's 状态 for, where the whole of it is; then 重试 where given, 详情, which opens what the engine said in place
 * (RunStatus), or where it said nothing, the inspector as the sentence does, and what the kernel offers to fix it, for a
 * page that may run; a failure of the edit steps also offers 编辑, which opens the editor on that step. A step that still
 * cannot run as it is is not offered 重试, which would stop on it at once.
 */
export function Failed({
  store,
  id,
  run,
  mayRun,
  mayEdit,
  actions,
  retry,
  inspected,
  children,
}: {
  store: Store
  id: string
  run: Extract<RunState, { state: 'failed' }>
  mayRun: boolean
  mayEdit: boolean
  actions: CardActions
  /**
   * Runs again what failed, at what the button says its edit steps cost and where they go (`shown`); none where the
   * card's run button already says 重试, or nothing can be made again. A job of an earlier run that was lost is waited
   * for instead.
   */
  retry: ((shown?: ShownPlaces) => void) | undefined
  /** The inspector is on this card: the card is the one selected. */
  inspected: boolean
  /** What else the band carries at the end of its chips, as the card's count of results. */
  children?: ReactNode
}) {
  const model = useStore(store, (s) => modelNameOf(s, id))
  const node = useStore(store, (s) => s.doc.nodes[id])
  const failure = useFailure(store, id, run)
  const lost = useStore(store, (s) => (retry ? lostJob(s, id, run.kind) : undefined))
  const again = useStore(store, (s) => ordersAgain(s, run))
  const cost = useAgainCosts(store, retry && run, failure)
  // One that names the price its run stopped on sends that (`act.retryPicture`).
  useDrawn(store, run.retry ? null : cost?.said)
  // Neither opens what is already on screen: while the inspector shows this card's 状态, it would do nothing.
  const shown = useStore(store, (s) => inspected && paramsOpen(s, id) && !s.foldedSections.includes('状态'))
  const details = () => {
    actions.select(id)
    store.set({ inspectorFolded: false, foldedSections: store.state.foldedSections.filter((n) => n !== '状态') })
  }
  return (
    <div className="card2d-error">
      <Alert />
      <RunStatus
        store={store}
        status={{ text: failure?.line ?? run.message, bad: true }}
        run={run}
        className="card2d-reason"
        model={model}
        {...(shown ? {} : { onWhole: details })}
        {...(mayRun ? { onFix: (i, said) => actions.fix(id, i, said) } : {})}
        first={lost && <WaitAgain lost={lost} look="chip card2d-retry" />}
      />
      {retry && !lost && !failure?.stuck && !failure?.checking && (
        <button className="chip card2d-retry" data-tip={again ? ORDERS_AGAIN : undefined} onClick={() => retry(failure?.places)}>
          {againWords(run, cost, readImage(node)?.recipe ?? undefined)}
        </button>
      )}
      {!shown && !run.detail && (
        <button className="chip" onClick={details}>
          详情
        </button>
      )}
      {run.kind === 'steps' && mayEdit && (
        <button className="chip" onClick={() => actions.edit(id, failure?.step)}>
          编辑
        </button>
      )}
      {children}
    </div>
  )
}
