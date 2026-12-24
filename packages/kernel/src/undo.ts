/**
 * Undo for the person at a page. Taking back a turn (an agent's, a plugin action's) deletes what the turn made, also
 * what the person has edited since, and taking back a step under someone else's later ones can delete what they edited;
 * that loses work, so the person is asked first. Later writes the undo keeps need no question: they survive, and the
 * result counts them for the page to tell.
 */
import type { Actor, CommandBus, Conflict, ProjectDocument, Travel, UndoTarget } from '@picreation/core'
import type { AskAnswer, AskRequest } from './shared/ask'
import type { UndoOutcome } from './shared/calls/document'
import { filmName, filmPlace } from './shared/film'

export interface UndoParts {
  /** The open project's bus. It is looked up again after the question, since another project may have opened meanwhile. */
  bus(): CommandBus
  ask(request: AskRequest): Promise<AskAnswer>
  /** On a server's kernel, the account of the person undoing (`Session.stepAccount`), whose steps their undo takes. */
  account?: string
}

/**
 * Whose steps the undo and redo of `actor` take, for the person `account`, given only on a server's kernel. There the
 * person's, whoever made them: their own, their agent's turns and the plugin actions they started, the owner's too, so
 * nobody's undo takes back what another person or their agent did. Elsewhere the owner's (`user`, no target) are the
 * newest of anyone's but the other people's at pages, and anyone else's are only their own.
 */
export const undoTarget = (actor: Actor, account: string | undefined): UndoTarget | undefined =>
  account !== undefined ? { account } : actor === 'user' ? undefined : { actor }

const VISIT = 'visit:'

/**
 * The bus's turn for the writes of a person's one `visit` to a field. It is named apart from the turns of agents and
 * plugins, so a page's write never joins one of those, and the person is never told their own typing was a turn.
 */
export const visitTurn = (visit: string): string => `${VISIT}${visit}`

/**
 * Undoes as `actor`, the person at page `client`, the newest step of theirs (`undoTarget`), or with `turn` that turn's
 * newest step; with `step`, only while that is the step that last wrote at that revision (`Travel.step`). A step whose
 * undo deletes records someone else edited since is undone only once the person agrees; any other at once.
 */
export async function undoAsking(
  parts: UndoParts,
  actor: Actor,
  client: string | undefined,
  turn?: string,
  baseRev?: number,
  step?: number,
): Promise<UndoOutcome> {
  const bus = parts.bus()
  const target: UndoTarget | undefined = turn !== undefined ? { turn } : undoTarget(actor, parts.account)
  const undo = (travel: Travel) =>
    target === undefined
      ? bus.undo(travel)
      : 'turn' in target
        ? bus.undoTurn(target.turn, travel)
        : 'account' in target
          ? bus.undoByAccount(target.account, travel)
          : bus.undoByActor(target.actor, travel)
  const meant = step === undefined ? {} : { step }
  const given: Travel = { actor, ...(baseRev === undefined ? {} : { baseRev }), ...meant }
  // A page behind the document would be asked about a step it has not seen, and one naming another step about that
  // other; the bus refuses those instead.
  if ((baseRev !== undefined && baseRev !== bus.rev) || (step !== undefined && bus.undoRevOf(target) !== step)) return undo(given)
  const preview = bus.undoPreview(target)
  // Any undo but of the newest step can delete what was edited since: a turn's step, and anyone's plain step under the
  // later steps of people whose steps their undo skips.
  const removed = preview ? preview.conflicts.filter((c) => c.kind === 'removes-edited') : []
  if (!preview || removed.length === 0) return undo(given)
  const seen = bus.rev
  const answer = await parts.ask({
    title: `${preview.turn === undefined || preview.turn.startsWith(VISIT) ? '撤销这一步会删掉别人' : '撤销这一轮会删掉你'}之后改过的 ${removed.length} 处`,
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
  return undo({ actor, baseRev: seen, ...meant })
}

/**
 * A record the undo deletes, as the person knows it: a picture or frame by its name, a line by the two it joins, a part
 * of the film by what it is.
 */
function named(doc: ProjectDocument, { table, id }: Conflict): string {
  if (filmPlace(id)) return filmName(doc.nodes, id)
  const name = (node: string) => {
    const value = doc.nodes[node]?.params.name
    return typeof value === 'string' && value !== '' ? `「${value}」` : '未命名图片'
  }
  const edge = table === 'edges' ? doc.edges[id] : undefined
  return edge ? `${name(edge.from.node)}到${name(edge.to.node)}的连线` : name(id)
}
