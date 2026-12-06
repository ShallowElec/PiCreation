/**
 * Text nodes: a description written once on the canvas and given to any number of pictures by a line into each one's
 * 文本 port, so changing it changes what all of them are drawn from. The text node itself makes nothing.
 */
import type { NodeRecord, ProjectDocument } from '@picreation/core'
import { z } from 'zod'

export const TEXT = 'text'
/** The port a text leaves by. */
export const TEXT_OUT = 'text'

export const textParamsSchema = z.object({ name: z.string(), text: z.string() })
export type TextParams = z.infer<typeof textParamsSchema>

/** A text node's box in world units, at its top-left: as wide as a new picture, tall enough for a few lines. */
export const TEXT_BOX = { w: 320, h: 160 }

export function readText(node: NodeRecord | undefined): TextParams | null {
  if (!node || node.type !== TEXT) return null
  const parsed = textParamsSchema.safeParse(node.params)
  return parsed.success ? parsed.data : null
}

/** The name a new text gets, after how many texts there are, the same whether the person or an agent adds it. */
export const nextTextName = (doc: ProjectDocument) => `文本 ${Object.values(doc.nodes).filter((n) => n.type === TEXT).length + 1}`
