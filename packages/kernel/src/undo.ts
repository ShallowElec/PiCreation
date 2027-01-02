/**
 * Undo for the person at a page. Taking back a turn (an agent's, a plugin action's) deletes what the turn made, also
 * what the person has edited since, and taking back a step under someone else's later ones can delete what they edited;
 * that loses work, so the person is asked first. Later writes the undo keeps need no question: they survive, and the
 * result counts them for the page to tell.
 */
import type {
  Actor,
  Beside,
  Change,
  CommandBus,
  Conflict,
  Edited,
  NodeRecord,
  ProjectDocument,
  Travel,
  Undone,
  UndoTarget,
} from '@picreation/core'
import { changesOf } from './activityChanges'
import { plain } from './plain'
import type { Session } from './session'
import { EDIT_RUN, type ActivityChange, type ActivityEntry, type StepChoice } from './shared/activity'
import type { AskAnswer, AskRequest } from './shared/ask'
import { documentCalls, type EditedSince, type TurnUndone, type UndoOutcome } from './shared/calls/document'
import { parseArgs } from './shared/rpc'
import { changedLock, lockText } from './shared/editCut'
import { filmName, filmPlace, readFilm } from './shared/film'
import { followCut } from './shared/followCut'
import { NOTHING_OFFERED, readImage, shownResult, stepChain, titleAt } from './shared/image'
import { stillOf } from './shared/media'
import { choicesOf, isChanged, isSame } from './shared/steps'
import type { CutRecord } from './shared/timeline'

/** A step that created a version cannot remove it with someone else's subsequent locks. */
export function keepProtectedCut(node: NodeRecord, made: NodeRecord | undefined): boolean {
  if (node.type !== 'cut' || made?.type !== 'cut' || node === made) return false
  const now = node.params as CutRecord
  const was = made.params as CutRecord
  if (now.locked.some((track) => !was.locked.includes(track))) return true
  for (const track of ['clips', 'overlays'] as const) {
    if (!now[track]?.some((clip) => clip.protected)) continue
    const pinned = new Set(was[track]?.filter((clip) => clip.protected).map((clip) => clip.id))
    if (now[track]?.some((clip) => clip.protected && !pinned.has(clip.id))) return true
  }
  return false
}

/** A field-wise undo can move a protected picture or a locked sound without writing that item at all. */
export function undoCutProblem(changes: readonly Change[], doc: ProjectDocument, historyFrom?: ProjectDocument): string | null {
  if (!historyFrom) return null
  for (const { table, id, before, after } of changes) {
    if (table !== 'nodes' || !before || !after || !('params' in before) || before.type !== 'cut') continue
    const place = filmPlace(id)!
    const view = (document: ProjectDocument) => {
      const episode = readFilm(document.nodes).film.episodes.find((item) => item.id === place.episode)
      const cut = episode?.cuts.find((item) => item.id === place.item)
      return episode && cut && followCut(document, episode, cut, NOTHING_OFFERED)
    }
    const current = view(historyFrom)
    if (!current || !(current.locked.length || current.clips.some((c) => c.protected) || current.overlays?.some((c) => c.protected)))
      continue
    const next = view(doc)
    if (!next) continue
    // The step may itself unlock a track or restore its lock. Only locks that survive the merge constrain the edit.
    const remains = (track: CutRecord['locked'][number]) => next.locked.includes(track)
    const from = current.locked.every(remains) ? current : { ...current, locked: current.locked.filter(remains) }
    const track = changedLock(from, next)
    if (track) return lockText(track)
  }
  return null
}

export interface UndoParts {
  /** The open project's bus. It is looked up again after the question, since another project may have opened meanwhile. */
  bus(): CommandBus
  ask(request: AskRequest): Promise<AskAnswer>
  /** The open project's records, for what a turn of 小派's ran and paid for. */
  session?(): Pick<Session, 'activity' | 'ledger'>
  /** On a server's kernel, the account of the person undoing (`Session.stepAccount`), whose steps their undo takes. */
  account?: string
  /** Approval of an agent's specific undo. Issued only when the bus is about to take the step. */
  grant?(): string
}

/**
 * Whose steps the undo and redo of `actor` take, for the person `account`, given only on a server's kernel. There the
 * person's: their own and the plugin actions they started, the owner's too. Elsewhere the owner's (`user`, no target)
 * are those and what nobody else did, and anyone else's are only their own. The turns of their 小派 that are over are
 * among the person's (`CommandBus.startTurn`). An external agent's are nobody's: they go back by name (`undoTask`,
 * `undoAsking` with a turn), which is a step of the person's who does it.
 */
export function undoTarget(actor: Actor, account: string | undefined): UndoTarget | undefined {
  if (actor.startsWith('agent:') || actor.startsWith('external:')) return { actor }
  return account !== undefined ? { account } : actor === 'user' ? undefined : { actor }
}

const VISIT = 'visit:'

/**
 * The bus's turn for the writes of a person's one `visit` to a field. It is named apart from the turns of agents and
 * plugins, so a page's write never joins one of those, and the person is never told their own typing was a turn.
 */
export const visitTurn = (visit: string): string => `${VISIT}${visit}`

/**
 * Undoes as `actor`, the person at page `client`, the newest step of theirs (`undoTarget`), or with `turn` that turn's
 * newest step; with `step`, only while that is the step that last wrote at that revision (`Travel.step`). A step whose
 * undo deletes records someone else edited since is undone only once the person agrees; any other at once. Of a turn of
 * 小派's they are asked about any field written since too, which then stays.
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
  const undo = (travel: Travel, edited?: Edited) => {
    if (parts.grant) travel.grant = parts.grant()
    return target === undefined
      ? bus.undo(travel, edited)
      : 'turn' in target
        ? bus.undoTurn(target.turn, travel)
        : 'account' in target
          ? bus.undoByAccount(target.account, travel, edited)
          : bus.undoByActor(target.actor, travel)
  }
  const meant = step === undefined ? {} : { step }
  const by = parts.account === undefined ? {} : { account: parts.account }
  const given: Travel = { actor, ...by, ...(baseRev === undefined ? {} : { baseRev }), ...meant }
  // The dispatcher has already weighed the exact conflicts and rechecks this revision when issuing the grant.
  // A second, page-only question would outlive the call and could undo something after the person stopped the agent.
  if (parts.grant) return undo({ ...given, baseRev: baseRev ?? bus.rev })
  // A page behind the document would be asked about a step it has not seen, and one naming another step about that
  // other; the bus refuses those instead.
  if ((baseRev !== undefined && baseRev !== bus.rev) || (step !== undefined && bus.undoRevOf(target) !== step)) return undo(given)
  const preview = bus.undoPreview(target)
  if (preview?.agent && preview.turn !== undefined) {
    const { turn: task } = preview
    const { activity, ledger } = parts.session?.() ?? {}
    const edits = editedSince(bus, { steps: bus.stepsOf(task) }, preview.conflicts, activity?.cut ?? ((text) => text))
    const at = bus.rev
    const asked = bus.undoRevOf(target)
    const steps = bus.stepsOf(task)
    // An external agent or a plugin may have made the change, which is not to be put down to the person. Nor is one without a
    // writer, which a run made, for whoever asked.
    const isTheirs = preview.conflicts.every(({ table, id }) => {
      const writer = bus.writerBut('system', table, id, Math.min(...steps))
      return writer === 'user' || !!writer?.startsWith('agent:')
    })
    if (edits.length) {
      const answer = await parts.ask({
        title: parts.account === undefined && isTheirs ? `你之后改过其中 ${edits.length} 处` : `其中 ${edits.length} 处之后又改过`,
        details: [...new Set(edits.map(({ node }) => node ?? ''))].map((id) => ({
          type: 'text',
          text: named(bus.document, { table: 'nodes', id }),
        })),
        accept: '撤销其余',
        decline: '取消',
        origin: { kind: 'undo', label: preview.label },
        ...(client === undefined ? {} : { client }),
      })
      const now = parts.bus()
      if (answer.action !== 'accept')
        return { ok: false, code: 'declined', message: `undo of ${preview.label} not agreed (${answer.action})`, rev: now.rev }
      if (now !== bus) return { ok: false, code: 'stale', message: 'another project opened while the person was asked', rev: now.rev }
      // No turn counts while 小派 works, so the next step may be the very edit that was to stay.
      if (now.rev === at && now.undoRevOf(target) !== asked)
        return { ok: false, code: 'failed', message: '小派又开始了，停下后再撤销', rev: now.rev }
    }
    const outcome = undo({ ...given, baseRev: at, ...(asked !== undefined && { step: asked }) }, edits.length ? 'keep' : undefined)
    if (!outcome.ok) return outcome
    const paid = ledger?.turn(task).entries.some(({ kind, cost }) => kind !== 'llm' && cost.some(({ amount }) => amount > 0))
    const result: TurnUndone = { ...(outcome.result as Undone), turn: task, ...(paid && { paid: true }) }
    return { ...outcome, result }
  }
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
  return undo({ actor, ...by, baseRev: seen, ...meant })
}

/** What an agent's task did that is to be taken back: all of it or, with `cards`, what it did to those. */
export interface TaskUndone {
  /** The task by the turn it is (`ActivityEntry.turn`). */
  task: string
  cards?: string[] | undefined
  /** The person's answer about what was changed since: what becomes of it, as it was at revision `rev`, that of the question. */
  edited?: { choice: Edited; rev: number } | undefined
}

const taskParts = (bus: CommandBus, { task, cards }: TaskUndone) => ({ steps: bus.stepsOf(task), ...(cards ? { nodes: cards } : {}) })

/** The loss to approve for an agent's history line. A normal, field-wise undo leaves later edits alone. */
export function agentHistory(
  bus: CommandBus,
  actor: Actor,
  id: string,
  args: unknown,
): { rev: number; facts: string[]; targets: string[] } {
  const task = id === 'undoTask' ? parseArgs(documentCalls.undoTask, args)[0] : undefined
  const target = task ? taskParts(bus, task) : id === 'undoTurn' ? { turn: parseArgs(documentCalls.undoTurn, args)[0] } : { actor }
  const preview = bus.undoPreview(target, id === 'redo' ? 'redo' : 'undo')
  const conflicts = (preview?.conflicts ?? []).filter(({ kind }) =>
    task ? task.edited?.choice === 'replace' && kind !== 'held' : kind === 'removes-edited',
  )
  const targets = new Set<string>()
  const facts = conflicts.map((conflict) => {
    const edge = conflict.table === 'edges' && bus.document.edges[conflict.id]
    if (edge) {
      targets.add(edge.from.node)
      targets.add(edge.to.node)
    } else if (conflict.table === 'nodes') targets.add(conflict.id)
    const action = conflict.kind === 'removes-edited' ? '删除' : '覆盖'
    return `会${action}之后改过的${plain(named(bus.document, conflict), 100)}`
  })
  return { rev: bus.rev, facts, targets: [...targets] }
}

/**
 * Undoes as `actor` what an agent's task did in the open project, as one step. Where someone has changed the same since it
 * changes nothing and says what, for the page to ask in its place; an answer holds only for what the question showed, so
 * it asks again once any of that was changed after. A card that still shows a picture the task made there shows the one it
 * had before again; the new one stays among its results. `account` is the person's on a server's kernel, and one who is
 * `only` that takes back what was done for them alone: anyone there but the project's owner.
 */
export function undoTask(
  session: Pick<Session, 'bus' | 'activity' | 'project'>,
  { actor, account, only = false, grant }: { actor: Actor; account?: string; only?: boolean; grant?(): string },
  { task, cards, edited }: TaskUndone,
): UndoOutcome | EditedSince {
  const { bus } = session
  const parts = taskParts(bus, { task, cards })
  const runs = runsOf(session.activity, task)
  if (only && [...bus.accountsOf(parts.steps), ...runs.map((run) => run.account)].some((of) => of !== account))
    return { ok: false, code: 'denied', message: '只能撤销自己和自己的 Agent 做的修改', rev: bus.rev }
  const met = (bus.undoPreview(parts)?.conflicts ?? []).filter(({ kind }) => kind !== 'held')
  const edits = editedSince(bus, parts, met, session.activity?.cut ?? ((text) => text))
  const isAnswered = edited && !met.some(({ table, id }) => bus.writerBut('system', table, id, edited.rev) !== undefined)
  if (edits.length && !isAnswered) return { ok: false, code: 'edited', message: 'someone has changed the same since', edits, rev: bus.rev }
  const [run] = runs
  // Command history does not survive closing the project. Only an exact receipt can stand in for a step's choice.
  const saved = parts.steps.length ? [] : savedChoices(bus.document, runs, cards, session.project)
  if (!saved) return { ok: false, code: 'conflict', message: '无法确认这轮编辑的原结果，已保留当前选择', rev: bus.rev }
  const beside: Beside | undefined = run && {
    ...{ actor: run.actor, turn: task, label: run.task ? `${run.name ?? '小派'}：${run.task}` : run.title },
    ...(account === undefined || run.account === undefined ? {} : { account: run.account }),
    changes: (doc) => {
      const bases = picturesBack(doc, runs, cards)
      return saved.length ? [...saved, ...bases.filter(({ id }) => !saved.some((change) => change.id === id))] : bases
    },
  }
  return bus.undoParts(
    parts,
    { actor, ...(account === undefined ? {} : { account }), ...(grant && { grant: grant() }) },
    edited?.choice,
    beside,
  )
}

/** The runs of `task`, oldest first. */
const runsOf = (activity: Session['activity'], task: string): ActivityEntry[] =>
  (activity?.newest(Infinity) ?? []).filter((e) => e.kind === 'run' && e.turn === task).reverse()

/** A thumbnail alone identifies neither a run nor a step. Leave the card alone if any link in the chain is ambiguous. */
function savedChoices(
  doc: ProjectDocument,
  runs: readonly ActivityEntry[],
  cards: readonly string[] | undefined,
  project: Session['project'],
): Change[] | undefined {
  const old = new Map<string, NodeRecord>()
  for (const run of runs.toReversed()) {
    if (run.title !== EDIT_RUN || !run.actor.startsWith('agent:') || run.undone) continue
    const id = run.targets?.[0]?.id
    if (cards && (!id || !cards.includes(id))) continue
    if (!id || run.targets?.length !== 1 || run.outcome !== 'done' || !run.stepChoices?.length) return
    const node = old.get(id) ?? doc.nodes[id]
    const p = readImage(node)
    if (!node || !p) return
    for (const { step, input, before, after } of run.stepChoices.toReversed()) {
      const link = stepChain(p).find((item) => item.step.id === step)
      if (!link?.step.on || link.input !== input || !link.used || !link.output?.variants || isChanged(link)) return
      const choices = choicesOf(link)
      const unique = ({ asset, at }: StepChoice['before']) => {
        const matches = choices.filter((r) => r.asset === asset && r.made.at === at && r.made.kept)
        return matches.length === 1 ? matches[0] : undefined
      }
      const [was, made] = [unique(before), unique(after)]
      if (!was || !made || !isSame(made, link.used) || !isSame(made, link.output)) return
      if ([was, made].some((r) => !project.peekAsset(r.asset) || (r.poster && !project.peekAsset(r.poster)))) return
      p.outputs[step] = { ...was, variants: link.output.variants }
      // A different setting may take precedence over the saved choice. Do not rewrite it after a restart.
      if (!isSame(was, stepChain(p).find((item) => item.step.id === step)?.used)) return
    }
    old.set(id, { ...node, params: { ...node.params, outputs: p.outputs } })
  }
  return [...old].map(([id, after]) => ({ table: 'nodes', id, before: doc.nodes[id]!, after }))
}

/** What has the cards show the pictures they had before `runs`, oldest first, where they show what those made and still have the others. */
function picturesBack(doc: ProjectDocument, runs: readonly ActivityEntry[], cards: readonly string[] | undefined): Change[] {
  const made = Map.groupBy(
    runs.flatMap(({ title, changes = [] }) =>
      title === EDIT_RUN ? [] : changes.filter(({ field, node }) => field === 'picture' && (!cards || cards.includes(node ?? ''))),
    ),
    ({ node }) => node ?? '',
  )
  return [...made].flatMap(([id, pictures]): Change[] => {
    const [was, is] = [pictures[0]?.before, pictures.at(-1)?.after]
    const node = doc.nodes[id]
    const p = readImage(node)
    const shown = p && shownResult(p)
    if (!node || !shown || !was || !is || !('asset' in was) || !('asset' in is) || stillOf(shown) !== is.asset) return []
    const current = p.results.findIndex((result) => stillOf(result) === was.asset)
    return current < 0 ? [] : [{ table: 'nodes', id, before: node, after: { ...node, params: { ...node.params, current } } }]
  })
}

/**
 * The fields the steps in `parts` changed that hold something else since, from what the steps left there to what is there
 * now, and as `card` each card the undo would delete that someone has edited.
 */
function editedSince(
  bus: CommandBus,
  parts: Parameters<CommandBus['partsChanges']>[0],
  met: readonly Conflict[],
  cut: (text: string) => string,
): ActivityChange[] {
  const { document } = bus
  const changes = bus.partsChanges(parts)
  const edits = met.flatMap(({ table, id, kind }): ActivityChange[] => {
    const now = document[table][id]
    if (!now) return []
    const line = 'from' in now ? now : undefined
    if (kind === 'removes-edited') {
      // A line someone drew to a card the undo deletes: it is that card they would miss.
      const made = line && [line.from.node, line.to.node].find((end) => changes.some((c) => c.id === end && !c.before))
      return [{ node: made ?? line?.to.node ?? id, field: 'card' }]
    }
    const own = changes.filter((c) => c.table === table && c.id === id)
    const [first, last] = [own[0]?.before, own.at(-1)?.after]
    if (!first || !last) return []
    const fields = (before: Change['before'], after: Change['after']) =>
      changesOf([{ table, id, before, after } as Change], document, cut).changes ?? []
    const mine = new Set(fields(first, last).map(({ field }) => field))
    return fields(last, now).filter(({ field }) => mine.has(field))
  })
  return [...new Map(edits.map((edit) => [`${edit.node} ${edit.field}`, edit])).values()]
}

/**
 * A record the undo deletes, as the person knows it: a picture or frame by its name, a line by the two it joins, a part
 * of the film by what it is.
 */
function named(doc: ProjectDocument, { table, id }: Pick<Conflict, 'table' | 'id'>): string {
  if (filmPlace(id)) return filmName(doc.nodes, id)
  const name = (node: string) => {
    const value = titleAt(doc, node) ?? doc.nodes[node]?.params.name
    return typeof value === 'string' && value !== '' ? `「${value}」` : '未命名图片'
  }
  const edge = table === 'edges' ? doc.edges[id] : undefined
  return edge ? `${name(edge.from.node)}到${name(edge.to.node)}的连线` : name(id)
}
