import type { ProjectDocument } from '@picreation/core'
import { ran, readImage, type Provenance } from '../shared/image'
import { resultsOf } from '../shared/steps'

/**
 * What `doc` records of a model that made asset `asset`, for a file that does not say it itself: one stored before the app
 * labelled what it stores, or of a kind that takes no label. Undefined when it records none; with neither `backend` nor
 * `producer` when it does not know which one.
 */
export function madeIn(
  doc: ProjectDocument,
  asset: string,
): { backend?: Provenance['backend'] | undefined; producer?: string } | undefined {
  const pictures = Object.values(doc.nodes).flatMap((node) => readImage(node) ?? [])
  const seen = new Set<string>()
  for (let id: string | undefined = asset; id !== undefined && !seen.has(id);) {
    seen.add(id)
    const isIt = (file: { asset: string; poster?: string }) => file.asset === id || file.poster === id
    const result = pictures
      .flatMap((p) => p.results)
      .filter(ran)
      .find((r) => isIt(r) || r.extras?.some(isIt) || r.layers?.some(isIt) || (r.tracking && isIt(r.tracking.mask)))
    if (result) return { backend: result.made.provenance?.backend }
    // Any result a step has, not only the one in use: each says who made it, and of what.
    const output = pictures
      .flatMap((p) => Object.values(p.outputs))
      .flatMap(resultsOf)
      .find(isIt)
    if (output?.made.producer !== undefined) return { producer: output.made.producer }
    // A step that made nothing new gives what it read, back to the picture the steps started from.
    id = output?.made.input
  }
  return undefined
}
