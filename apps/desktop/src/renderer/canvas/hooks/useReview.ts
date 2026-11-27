import { useRef, useState, type RefObject } from 'react'
import * as act from '../../actions'
import { openDelivery } from '../../chrome/ExportCard'
import type { Store } from '../../store'
import type { Picture } from '../layers/NodesLayer'
import { leave, like, next, openReview, pick, picksOf, prev, show, toggleGrid, toggleLikedOnly, type Review, type Stacks } from '../review'
import type { ReviewCommands } from '../ReviewView'

/** The stack being reviewed, and what the review's keys and buttons do to it. */
export interface ReviewState {
  review: Review | null
  reviewRef: RefObject<Review | null>
  pictures(id: string): Picture['p'] | undefined
  commands: ReviewCommands & { open(ids: string[]): void; close(): void }
  /** The pictures are back in their places. */
  closed(): void
}

/** Review over the canvas's pictures `itemsRef`, which the document has as the canvas last drew. */
export function useReview(store: Store, itemsRef: RefObject<ReadonlyMap<string, Picture>>): ReviewState {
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
        if (liking) void act.likeResult(liking.item.node, liking.item.result, liking.liked)
      },
      pick: () => {
        const picked = reviewRef.current && pick(reviewRef.current, pictures)
        if (!picked) return
        void act.setCurrent(picked.item.node, picked.item.result)
        setReview(picked.review)
      },
      export: () => {
        const picks = reviewRef.current ? picksOf(reviewRef.current, pictures) : []
        if (picks.length) openDelivery(store, 'export', { picks })
      },
    },
  }
}
