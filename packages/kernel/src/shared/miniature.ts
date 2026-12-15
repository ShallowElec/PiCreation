/**
 * A project's miniature, as its island in the library shows it. The kernel makes it from a saved project.json and the
 * page from the open project's live document, so the open island shows exactly what the canvas does.
 */
import type { NodeRecord } from '@picreation/core'
import { LAYOUT_LIMIT, type ProjectSummary } from './api'
import { IMAGE, isVideo, nodeRect, readImage, shownResult, stillOf } from './image'

const NOWHERE = { x: 0, y: 0, w: 0, h: 0 }

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * How many pictures `nodes` hold and how many of them are videos, the box around them, and the largest of them, the
 * newest first among equals.
 */
export function miniatureOf(nodes: readonly unknown[]): Pick<ProjectSummary, 'pictures' | 'videos' | 'bounds' | 'layout'> {
  const images = nodes.filter((n): n is NodeRecord => isObject(n) && n['type'] === IMAGE)
  // Nodes keep the order they were added in, so a later one is a newer one.
  const boxes = images.flatMap((node, order) => {
    const p = readImage(node)
    if (!p) return []
    const shown = shownResult(p)
    return [{ ...nodeRect(node, p), thumb: (shown && stillOf(shown)) ?? null, order }]
  })
  const x = Math.min(...boxes.map((b) => b.x))
  const y = Math.min(...boxes.map((b) => b.y))
  const bounds = boxes.length
    ? { x, y, w: Math.max(...boxes.map((b) => b.x + b.w)) - x, h: Math.max(...boxes.map((b) => b.y + b.h)) - y }
    : NOWHERE
  const layout = boxes
    .sort((a, b) => b.w * b.h - a.w * a.h || b.order - a.order)
    .slice(0, LAYOUT_LIMIT)
    .map(({ x, y, w, h, thumb }) => ({ x, y, w, h, thumb }))
  const videos = images.filter((node) => {
    const p = readImage(node)
    return p !== null && isVideo(p)
  }).length
  return { pictures: images.length, videos, bounds, layout }
}
