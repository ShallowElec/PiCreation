/**
 * What the state looked at made, newest first: a small picture of each, of the marked part where a part was. A press
 * takes one into use, with the words, the mask and the settings it was made with; pointing at one shows it meanwhile.
 */
import { useEffect, useState, type CSSProperties } from 'react'
import { thumbUrl } from '@picreation/kernel/shared/api'
import { stillOf } from '@picreation/kernel/shared/media'
import { choicesOf, isSame, type Size } from '@picreation/kernel/shared/steps'
import * as act from '../actions'
import type { Store } from '../store'
import { CountBadge } from '../ui/labels'
import { atOnce, maskIn } from './editPage'
import { pixelsOf } from './MaskTool'
import type { EditPage } from './hooks/useEditPage'

/** A part of a picture, in shares of its sides. */
export interface Part {
  x: number
  y: number
  w: number
  h: number
}

/** The shape of a result's tile (editPanel.css), and how many stand side by side before they scroll. */
const TILE = 74 / 60
const ABREAST = 4

/** How much wider than the marked part a tile shows, so the part is seen with what it borders on. */
const ROUND = 1.3

/** Masks are read this many pixels a side: a tile shows no finer. */
const GRID = 64

/** What of a mask, `data` as RGBA of GRID pixels a side, is marked; null for nothing or a picture not read. */
export function markedPart(data: ArrayLike<number>): Part | null {
  let [left, top, right, bottom] = [GRID, GRID, 0, 0]
  for (let y = 0; y < GRID; y++)
    for (let x = 0; x < GRID; x++) {
      if ((data[(y * GRID + x) * 4] ?? 0) < 128) continue
      left = Math.min(left, x)
      top = Math.min(top, y)
      right = Math.max(right, x + 1)
      bottom = Math.max(bottom, y + 1)
    }
  return right > left ? { x: left / GRID, y: top / GRID, w: (right - left) / GRID, h: (bottom - top) / GRID } : null
}

/** What a tile shows of a picture of `size` marked at `part`: all of the part, in the tile's shape, within the picture. */
export function tilePart(part: Part, { width, height }: Size): Part {
  const [w, h] = [part.w * width * ROUND, part.h * height * ROUND]
  const wide = Math.max(w, h * TILE)
  const fits = Math.min(1, width / wide, height / (wide / TILE))
  const shown = { w: (wide * fits) / width, h: ((wide / TILE) * fits) / height }
  const at = (from: number, marked: number, shows: number) => Math.min(Math.max(from + marked / 2 - shows / 2, 0), 1 - shows)
  return { x: at(part.x, part.w, shown.w), y: at(part.y, part.h, shown.h), ...shown }
}

/** The marked part of each mask, read once. */
const parts = new Map<string, Promise<Part | null>>()

/** The marked part of `mask`; null for none and until it is read. A mask that cannot be read crops nothing. */
function useMarkedPart(mask: string | null): Part | null {
  const [read, setRead] = useState<{ mask: string; part: Part | null } | null>(null)
  useEffect(() => {
    if (mask === null) return
    let current = true
    const asked =
      parts.get(mask) ??
      pixelsOf(mask, GRID, GRID).then(markedPart, () => {
        parts.delete(mask)
        return null
      })
    parts.set(mask, asked)
    void asked.then((part) => current && setRead({ mask, part }))
    return () => {
      current = false
    }
  }, [mask])
  return read?.mask === mask ? (read?.part ?? null) : null
}

/** Result `still` of `size` in its tile, `large` where it has more of the panel to itself, of what `mask` marks alone. */
function Tile({ still, size, mask, large }: { still: string; size: Size; mask: string | null; large: boolean }) {
  const part = useMarkedPart(mask)
  if (!part) return <img src={thumbUrl(still, large ? 1024 : 256)} alt="" draggable={false} />
  const { x, y, w, h } = tilePart(part, size)
  const style: CSSProperties = { left: `${(-x / w) * 100}%`, top: `${(-y / h) * 100}%`, width: `${100 / w}%`, height: `${100 / h}%` }
  return <img className="part" style={style} src={thumbUrl(still, large || w < 0.5 ? 1024 : 256)} alt="" draggable={false} />
}

export function PictureResults({ store, page, mayEdit }: { store: Store; page: EditPage; mayEdit: boolean }) {
  const { node, link, doc, c } = page
  // A picture lists its own as they came.
  const results = link
    ? choicesOf(link).map((r) => ({
        r,
        on: isSame(r, link.used),
        mask: maskIn(c, r.made.step.settings),
        use: () => act.chooseVariant(store, node, link.step.id, r),
      }))
    : doc.results.map((r, at) => ({ r, on: at === doc.current, mask: null, use: () => act.setCurrent(store, node, at) })).reverse()
  // What works at once has one result, the last: a strip would come and go over the sliders that are being moved.
  if (results.length < 2 || (c && atOnce(c))) return null
  const choose = (i: number) => {
    const next = results[i]
    page.do.peek(null)
    if (mayEdit && next && !next.on) void next.use()
  }
  const chosen = Math.max(
    0,
    results.findIndex((r) => r.on),
  )
  const current = results[chosen]
  const scrolls = results.length > ABREAST
  const pair = results.length === 2
  return (
    <section
      className={`edit-results${scrolls ? ' scrolls' : ''}${pair ? ' pair' : ''}`}
      data-original={!link || undefined}
      data-peeking={page.look.peek && (!current?.on || page.look.peek.asset !== current.r.asset)}
      aria-label="结果"
    >
      <h3 className="label">
        结果
        {scrolls && <CountBadge count={results.length} />}
      </h3>
      <div
        role="radiogroup"
        aria-label="结果"
        aria-disabled={!mayEdit || undefined}
        onKeyDown={(event) => {
          const by = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
          if (!by) return
          event.preventDefault()
          event.stopPropagation()
          const next = (chosen + by + results.length) % results.length
          event.currentTarget.querySelectorAll('button')[next]?.focus()
          choose(next)
        }}
      >
        {results.map(({ r, on, mask }, i) => {
          const still = stillOf(r)
          return (
            <button
              key={i}
              className={on ? 'on' : undefined}
              role="radio"
              aria-checked={on}
              tabIndex={i === chosen ? 0 : -1}
              aria-label={`结果 ${i + 1}`}
              onPointerEnter={() => page.do.peek(r.asset)}
              onPointerLeave={() => page.do.peek(null)}
              onClick={() => choose(i)}
            >
              {still && <Tile still={still} size={r} mask={mask} large={pair} />}
            </button>
          )
        })}
      </div>
    </section>
  )
}
