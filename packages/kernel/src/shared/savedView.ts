/**
 * Saved views: a named part of the canvas to come back to. Each is a node, so saving, renaming and deleting one are
 * commands that undo like any other edit, and the views are kept with the project. A view is about the canvas, not on
 * it: nothing draws it, lays it out or finds it in a search. Its node's position is the area's top-left corner, as a
 * frame's is, so the area has one home.
 */
import type { NodeRecord, Position, ProjectDocument } from '@picreation/core'
import { z } from 'zod'
import type { Box } from './frame'

export const VIEW = 'view'

/** The area's size in world units, and where the view goes among the others: `order` sorts them. */
export const viewParamsSchema = z.object({
  name: z.string().trim().min(1),
  w: z.number().positive(),
  h: z.number().positive(),
  order: z.number(),
})
export type ViewParams = z.infer<typeof viewParamsSchema>

export function readView(node: NodeRecord | undefined): ViewParams | null {
  if (!node || node.type !== VIEW) return null
  const parsed = viewParamsSchema.safeParse(node.params)
  return parsed.success ? parsed.data : null
}

export interface SavedView {
  id: string
  name: string
  /** The part of the world it shows. */
  rect: Box
}

/** The project's saved views in their order; of two at the same place, the one with the lower id first. */
export function savedViews(doc: ProjectDocument): SavedView[] {
  return Object.values(doc.nodes)
    .flatMap((node) => {
      const v = readView(node)
      return v ? [{ id: node.id, name: v.name, order: v.order, rect: { ...node.position, w: v.w, h: v.h } }] : []
    })
    .sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : 1))
    .map(({ id, name, rect }) => ({ id, name, rect }))
}

/**
 * A new view of `rect`, after the others, named 视图 and the lowest number no view of the project is named with, so
 * deleting one and saving another does not make two of the same name.
 */
export function newView(doc: ProjectDocument, rect: Box): { position: Position; params: ViewParams } {
  const views = Object.values(doc.nodes).flatMap((node) => readView(node) ?? [])
  const names = new Set(views.map((v) => v.name))
  let n = 1
  while (names.has(`视图 ${n}`)) n++
  const order = Math.max(0, ...views.map((v) => v.order)) + 1
  return { position: { x: rect.x, y: rect.y }, params: { name: `视图 ${n}`, w: rect.w, h: rect.h, order } }
}
