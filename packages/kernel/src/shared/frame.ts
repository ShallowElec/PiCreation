/**
 * Frames: a named area of the canvas that groups the nodes inside it. A node belongs to a frame when its middle is
 * inside the frame, so moving a node out takes it out of the group, and nothing has to be kept in step. A collapsed
 * frame shows as a small card and hides its nodes.
 */
import type { NodeRecord, Position, ProjectDocument } from '@picreation/core'
import { z } from 'zod'
import { bounds } from './layout'

export const FRAME = 'frame'

export const frameParamsSchema = z.object({
  name: z.string(),
  w: z.number().positive(),
  h: z.number().positive(),
  collapsed: z.boolean(),
})
export type FrameParams = z.infer<typeof frameParamsSchema>

/** The size a collapsed frame shows at, in world units. */
const COLLAPSED = { w: 260, h: 96 }

export function readFrame(node: NodeRecord | undefined): FrameParams | null {
  if (!node || node.type !== FRAME) return null
  const parsed = frameParamsSchema.safeParse(node.params)
  return parsed.success ? parsed.data : null
}

export interface Box {
  x: number
  y: number
  w: number
  h: number
}

/** A frame's area on the canvas: its full size, or the small card it folds into. */
export function frameBox(node: NodeRecord, f: FrameParams): Box {
  return { x: node.position.x, y: node.position.y, ...(f.collapsed ? COLLAPSED : { w: f.w, h: f.h }) }
}

/**
 * A new frame named `name` around `boxes`, with an even margin, as grouping pictures makes one; null for no boxes. Give
 * the boxes the cards take (`cardFootprint`, a picture's `pictureFootprint`), so the margin is the same above a title
 * as below a control row, and a card showing its row stays inside.
 */
export function frameAround(boxes: Box[], name: string): { position: Position; params: FrameParams } | null {
  const box = bounds(boxes)
  if (!box) return null
  const pad = 40
  return { position: { x: box.x - pad, y: box.y - pad }, params: { name, w: box.w + pad * 2, h: box.h + pad * 2, collapsed: false } }
}

/**
 * The nodes in a frame: those other than frames whose middle is inside its full area. Pictures and the cards of nodes
 * no plugin draws both count; `rectOf` says where a node is drawn, or null when it is not.
 */
export function membersOf(doc: ProjectDocument, frame: string, rectOf: (node: NodeRecord) => Box | null): string[] {
  const node = doc.nodes[frame]
  const f = readFrame(node)
  if (!node || !f) return []
  const { x, y } = node.position
  return Object.values(doc.nodes).flatMap((n) => {
    if (n.type === FRAME) return []
    const r = rectOf(n)
    if (!r) return []
    const cx = r.x + r.w / 2
    const cy = r.y + r.h / 2
    return cx >= x && cx <= x + f.w && cy >= y && cy <= y + f.h ? [n.id] : []
  })
}
