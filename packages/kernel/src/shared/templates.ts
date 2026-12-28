import { z } from 'zod'
import { itemId, templateLinkSchema, type LinkTag } from './productionFields'
import type { Cut } from './timeline'

export const templatesSchema = z
  .strictObject({
    type: z.literal('templates'),
    action: z
      .enum(['apply', 'update', 'unlink'])
      .describe('Use this cut as source. Apply once, update linked copies, or unlink without removing content.'),
    part: templateLinkSchema.shape.part.describe(
      'Intro/outro: adjoining edge pictures with contained layers. Titles/sound: captions or overlays/audio after any linked intro. Subtitles: default style only. Cast: all speaker voice settings.',
    ),
    targets: z
      .array(z.strictObject({ episodeId: itemId, cutId: itemId }))
      .min(1)
      .max(64)
      .refine((targets) => new Set(targets.map((target) => target.episodeId)).size === targets.length, '每集只能选择一个目标剪辑')
      .describe('Explicit edits in other episodes of this project, one per episode.'),
    items: z
      .array(itemId)
      .min(1)
      .max(128)
      .refine((ids) => new Set(ids).size === ids.length, '请勿重复选择片段')
      .optional()
      .describe(
        'Source item IDs. Required to apply media. Subtitles: optionally sample one cue. Omit on update to reuse the saved selection. Never for cast or unlink.',
      ),
  })
  .refine(({ action, part, items }) => {
    if (action === 'unlink' || part === 'cast') return !items
    if (part === 'subtitles') return !items || items.length === 1
    return action === 'update' || !!items
  }, '请选择与模板相符的来源片段')
export type TemplatesOp = z.infer<typeof templatesSchema>

/** A portable or independent edit keeps the content, not its upstream relationship. */
export function unlinkTemplates(cut: Cut, id?: string): Cut {
  const linked = (item: { template?: LinkTag }) => item.template && (id === undefined || item.template.id === id)
  const clear = <T extends { template?: LinkTag }>(items: T[]) => {
    if (!items.some(linked)) return items
    return items.map((item) => {
      if (!linked(item)) return item
      const copy = { ...item }
      delete copy.template
      return copy
    })
  }
  const clips = clear(cut.clips)
  const overlays = cut.overlays && clear(cut.overlays)
  const sounds = clear(cut.sounds)
  const captions = clear(cut.captions)
  const links = id === undefined ? undefined : cut.templateLinks?.filter((link) => link.id !== id)
  if (
    clips === cut.clips &&
    overlays === cut.overlays &&
    sounds === cut.sounds &&
    captions === cut.captions &&
    links?.length === cut.templateLinks?.length
  )
    return cut
  const { templateLinks: _, ...rest } = cut
  return { ...rest, clips, ...(overlays && { overlays }), sounds, captions, ...(links?.length && { templateLinks: links }) }
}
