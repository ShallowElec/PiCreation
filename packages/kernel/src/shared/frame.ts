/**
 * Frames: a named area of the canvas that groups the pictures inside it. A picture belongs to a frame when its middle
 * is inside the frame, so moving a picture out takes it out of the group, and nothing has to be kept in step. A
 * collapsed frame shows as a small card and hides its pictures.
 */
import type { NodeRecord, ProjectDocument } from '@picreation/core'
import { z } from 'zod'
import { readImage } from './image'

export const FRAME = 'frame'

const frameSchema = z.object({
  name: z.string(),
  w: z.number().positive(),
  h: z.number().positive(),
  collapsed: z.boolean(),
})
export type FrameParams = z.infer<typeof frameSchema>

/** The size a collapsed frame shows at, in world units. */
const COLLAPSED = { w: 260, h: 96 }

export function readFrame(node: NodeRecord | undefined): FrameParams | null {
  if (!node || node.type !== FRAME) return null
  const parsed = frameSchema.safeParse(node.params)
  return parsed.success ? parsed.data : null
}

/** Why `params` cannot be a frame's, in words for the user, or null when they can. */
export function frameParamsProblem(params: unknown): string | null {
  const parsed = frameSchema.safeParse(params)
  if (parsed.success) return null
  const issue = parsed.error.issues[0]
  return `分组的参数不对：${issue?.path.join('.') ?? ''} ${issue?.message ?? ''}`.trim()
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

/** The pictures in a frame: those whose middle is inside its full area. */
export function membersOf(doc: ProjectDocument, frame: string, rectOf: (node: NodeRecord) => Box | null): string[] {
  const node = doc.nodes[frame]
  const f = readFrame(node)
  if (!node || !f) return []
  const { x, y } = node.position
  return Object.values(doc.nodes).flatMap((n) => {
    if (!readImage(n)) return []
    const r = rectOf(n)
    if (!r) return []
    const cx = r.x + r.w / 2
    const cy = r.y + r.h / 2
    return cx >= x && cx <= x + f.w && cy >= y && cy <= y + f.h ? [n.id] : []
  })
}
