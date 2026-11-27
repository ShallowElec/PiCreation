/**
 * Undo for the person at a page. Taking back a turn (an agent's, a plugin action's) deletes what the turn made, also
 * what the person has edited since, and taking back one's own step under others' later ones can delete what they edited;
 * that loses work, so the person is asked first. Later writes the undo keeps need no
 * question: they survive, and the result counts them for the page to tell.
 */
import type { Actor, CommandBus, Conflict, ProjectDocument, Travel, UndoTarget } from '@picreation/core'
import type { AskAnswer, AskRequest } from './shared/ask'
import type { UndoOutcome } from './shared/calls/document'

export interface UndoParts {
  /** The open project's bus. It is looked up again after the question, since another project may have opened meanwhile. */
  bus(): CommandBus
  ask(request: AskRequest): Promise<AskAnswer>
}

/**
 * Undoes as `actor`, the person at page `client`, the newest step: of anyone for the owner (`user`), of their own for
 * anyone else; or with `turn` that turn's newest step. A plain step is undone at once; a turn whose undo deletes
 * records edited since is undone only once the person agrees.
 */
export async function undoAsking(
  parts: UndoParts,
  actor: Actor,
  client: string | undefined,
  turn?: string,
  baseRev?: number,
): Promise<UndoOutcome> {
  const bus = parts.bus()
  const target: UndoTarget | undefined = turn !== undefined ? { turn } : actor === 'user' ? undefined : { actor }
  const undo = (travel: Travel) =>
    target === undefined ? bus.undo(travel) : 'turn' in target ? bus.undoTurn(target.turn, travel) : bus.undoByActor(actor, travel)
  const given: Travel = { actor, ...(baseRev === undefined ? {} : { baseRev }) }
  // A page behind the document would be asked about a step it has not seen; the bus refuses that as stale instead.
  if (baseRev !== undefined && baseRev !== bus.rev) return undo(given)
  const preview = bus.undoPreview(target)
  // A turn's step, and a person's own step under others' later ones, can delete what was edited since, so they ask. The
  // owner's plain step is the newest that still does something: any step after it has been overwritten in full, so
  // nothing written there is left to lose.
  const asks = preview?.turn !== undefined || (target !== undefined && 'actor' in target)
  const removed = preview && asks ? preview.conflicts.filter((c) => c.kind === 'removes-edited') : []
  if (!preview || removed.length === 0) return undo(given)
  const seen = bus.rev
  const answer = await parts.ask({
    title: `${preview.turn === undefined ? '撤销这一步会删掉别人' : '撤销这一轮会删掉你'}之后改过的 ${removed.length} 处`,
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
  return undo({ actor, baseRev: seen })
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
