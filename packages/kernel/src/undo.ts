/**
 * Undo for the person at a page. Taking back a turn (an agent's, a plugin action's) deletes what the turn made, also
 * what the person has edited since; that loses their work, so they are asked first. Later writes the undo keeps need no
 * question: they survive, and the result counts them for the page to tell.
 */
import type { CommandBus, Conflict, ProjectDocument, Travel } from '@picreation/core'
import type { AskAnswer, AskRequest } from './shared/ask'
import type { UndoOutcome } from './shared/calls/document'

export interface UndoParts {
  /** The open project's bus. It is looked up again after the question, since another project may have opened meanwhile. */
  bus(): CommandBus
  ask(request: AskRequest): Promise<AskAnswer>
}

/**
 * Undoes the newest step, or with `turn` that turn's newest step, as the person at page `client`. A plain step is
 * undone at once; a turn whose undo deletes records edited since is undone only once the person agrees.
 */
export async function undoAsking(parts: UndoParts, client: string | undefined, turn?: string, baseRev?: number): Promise<UndoOutcome> {
  const bus = parts.bus()
  const undo = (travel: Travel) => (turn === undefined ? bus.undo(travel) : bus.undoTurn(turn, travel))
  const given: Travel = { actor: 'user', ...(baseRev === undefined ? {} : { baseRev }) }
  // A page behind the document would be asked about a step it has not seen; the bus refuses that as stale instead.
  if (baseRev !== undefined && baseRev !== bus.rev) return undo(given)
  const preview = bus.undoPreview(turn === undefined ? undefined : { turn })
  // Only a turn asks, and the question speaks of one. A plain step is the newest that still does something: any
  // step after it has been overwritten in full, so nothing written there is left to lose.
  const removed = preview?.turn === undefined ? [] : preview.conflicts.filter((c) => c.kind === 'removes-edited')
  if (!preview || removed.length === 0) return undo(given)
  const seen = bus.rev
  const answer = await parts.ask({
    title: `撤销这一轮会删掉你之后改过的 ${removed.length} 处`,
    details: removed.map((c) => ({ type: 'text', text: named(bus.document, c) })),
    accept: '仍要撤销',
    decline: '保留',
    danger: true,
    origin: { kind: 'undo', label: preview.label },
    ...(client === undefined ? {} : { client }),
  })
  const now = parts.bus()
  if (answer.action !== 'accept')
    return { ok: false, code: 'declined', message: `undo of ${preview.label} not agreed (${answer.action})`, rev: now.rev }
  // The person agreed to the step they were shown, not to one in another project or one the document has moved past.
  if (now !== bus) return { ok: false, code: 'stale', message: 'another project opened while the person was asked', rev: now.rev }
  return undo({ actor: 'user', baseRev: seen })
}

/** A record the undo deletes, as the person knows it: a picture or frame by its name, a line by the two it joins. */
function named(doc: ProjectDocument, { table, id }: Conflict): string {
  const name = (node: string) => {
    const value = doc.nodes[node]?.params.name
    return typeof value === 'string' && value !== '' ? `「${value}」` : '未命名的图'
  }
  const edge = table === 'edges' ? doc.edges[id] : undefined
  return edge ? `${name(edge.from.node)}到${name(edge.to.node)}的连线` : name(id)
}
