import { useRef, useState, type RefObject } from 'react'
import * as act from '../../actions'
import { openDelivery } from '../../chrome/ExportCard'
import type { Store } from '../../store'
import type { PictureVerbs } from '../cardActions'
import type { Picture } from '../layers/NodesLayer'
import {
  currentOf,
  leave,
  like,
  next,
  openReview,
  pick,
  picksOf,
  prev,
  shownOf,
  show,
  toggleGrid,
  toggleLikedOnly,
  type Review,
  type Stacks,
} from '../review'
import type { ReviewCommands } from '../ReviewView'

/** The stack being reviewed, and what the review's keys and buttons do to it. */
export interface ReviewState {
  review: Review | null
  reviewRef: RefObject<Review | null>
  pictures(id: string): Picture['p'] | undefined
  commands: ReviewCommands & { open(ids: string[]): void }
  /** The pictures are back in their places. */
  closed(): void
}

/**
 * Review over the canvas's pictures `itemsRef`, which the document has as the canvas last drew; `verbs` gives a picture's
 * 做同款 and 用作参考, which review hands to the canvas.
 */
export function useReview(
  store: Store,
  itemsRef: RefObject<ReadonlyMap<string, Picture>>,
  verbs: RefObject<((id: string) => PictureVerbs) | null>,
): ReviewState {
  const [review, setReview] = useState<Review | null>(null)
  const reviewRef = useRef(review)
  reviewRef.current = review
  const pictures = (id: string) => itemsRef.current.get(id)?.p
  const change = (to: (r: Review, stacks: Stacks) => Review) => setReview((r) => r && to(r, pictures))
  return {
    review,
    reviewRef,
    pictures,
    closed: () => setReview(null),
    commands: {
      open: (ids) => {
        const opened = openReview(ids, pictures)
        if (opened) setReview(opened)
      },
      close: () => change(leave),
      next: () => change(next),
      previous: () => change(prev),
      grid: () => change(toggleGrid),
      likedOnly: () => change(toggleLikedOnly),
      show: (item) => change((r, stacks) => show(r, stacks, item)),
      like: () => {
        const liking = reviewRef.current && like(reviewRef.current, pictures)
        if (liking) void act.likeResult(store, liking.item.node, liking.item.result, liking.liked)
      },
      pick: () => {
        const picked = reviewRef.current && pick(reviewRef.current, pictures)
        if (!picked) return
        void act.setCurrent(store, picked.item.node, picked.item.result)
        setReview(picked.review)
      },
      export: () => {
        const picks = reviewRef.current ? picksOf(reviewRef.current, pictures) : []
        if (picks.length) openDelivery(store, 'export', { picks })
      },
      // The results are listed by their place in their picture, so the ones after a removed one move up into the gap and
      // the next one shows; the last one removed leaves nothing to review, and review goes back.
      remove: () => {
        const r = reviewRef.current
        const item = r && !r.leaving ? currentOf(r, pictures) : undefined
        const p = item && pictures(item.node)
        const shown = item && p?.results[item.result]
        if (!r || !item || !p || !shown || !act.removable(p, item.result)) return
        void act.removeResult(store, item.node, shown.asset, shown.made?.at)
        if (shownOf(r, pictures).length === 1) change(leave)
      },
      same: (seed) => {
        const item = reviewRef.current && currentOf(reviewRef.current, pictures)
        if (!item) return
        change(leave)
        verbs.current?.(item.node).same(item.result, seed)
      },
      reference: () => {
        const item = reviewRef.current && currentOf(reviewRef.current, pictures)
        if (!item) return
        // A line carries what its picture shows, so the result becomes the one shown.
        if (pictures(item.node)?.current !== item.result) void act.setCurrent(store, item.node, item.result)
        change(leave)
        verbs.current?.(item.node).reference(null)
      },
    },
  }
}
