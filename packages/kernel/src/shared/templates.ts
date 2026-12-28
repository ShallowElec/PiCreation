import type { LinkTag } from './productionFields'
import type { Cut } from './timeline'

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
