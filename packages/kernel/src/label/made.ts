import type { ProjectDocument } from '@picreation/core'
import { readImage, type Provenance } from '../shared/image'

/**
 * What `doc` tells of a model that made asset `asset`, for a file that does not say it itself: one stored before the app
 * labelled what it stores, or of a kind that takes no label. Undefined when no model did, as far as the document knows;
 * without `backend` when it does not know which one.
 */
export function madeIn(doc: ProjectDocument, asset: string): Partial<Pick<Provenance, 'backend'>> | undefined {
  const pictures = Object.values(doc.nodes).flatMap((node) => readImage(node) ?? [])
  const seen = new Set<string>()
  for (let id: string | undefined = asset; id !== undefined && !seen.has(id);) {
    seen.add(id)
    const isIt = (file: { asset: string; poster?: string }) => file.asset === id || file.poster === id
    const result = pictures.flatMap((p) => p.results).find((r) => r.made && isIt(r))
    if (result) return result.made?.provenance ?? {}
    const output = pictures.flatMap((p) => Object.values(p.outputs)).find((o) => [o, ...(o.variants ?? [])].some(isIt))
    // A step that draws keeps its seed, and one that makes a video its cost; a cut-out costs too, and makes nothing new.
    if (output && (output.made.seed !== undefined || (output.kind && output.made.cost))) return {}
    // What another step made is as what it read, back to the picture the steps started from.
    id = output?.made.input
  }
  return undefined
}
