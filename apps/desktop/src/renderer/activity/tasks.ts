/** How 活动 groups what was done: a task an agent named, or what one agent or person did without a long pause. */
import type { Cost } from '@picreation/plugin-api'
import type { ActivityView } from '@picreation/kernel/shared/activity'
import { sumCosts } from '@picreation/kernel/shared/image'

/** How long nothing is done before what comes next is another task. */
export const PAUSE_MS = 10 * 60_000

export const isAgent = ({ actor }: Pick<ActivityView, 'actor'>): boolean => actor.startsWith('agent:') || actor.startsWith('external:')

/** Whether the person whose account is `account` did it themselves. */
export const isYours = (e: Pick<ActivityView, 'actor' | 'account'>, account: string): boolean =>
  !isAgent(e) && !e.actor.startsWith('plugin') && (e.account === undefined || e.account === account)

/** Something an agent looked at and nothing more, which a row counts together with those beside it. */
const isLook = (e: ActivityView) => e.kind === 'tool' && e.effect === 'read' && e.outcome === 'done' && !e.outside

/** When `e` ended, or was last heard of. */
export const endOf = (e: Pick<ActivityView, 'at' | 'ms'>): number => e.at + (e.ms ?? 0)

export interface Task {
  /** Its first entry's id, so it stays the same task while it grows. */
  id: string
  /** The oldest first. */
  entries: ActivityView[]
}

/** The turn that is `e`'s task, however long it takes: an outside agent's too, which has one until it pauses where it named none. */
const turnOf = (e: ActivityView): string | undefined => (isAgent(e) ? e.turn : undefined)

/** What an undo names an agent's task by. */
export const undoIdOf = ({ entries }: Task): string | undefined => entries.map(turnOf).find((turn) => turn !== undefined)

/** `entries` as tasks, the one begun last first. */
export function tasksOf(entries: readonly ActivityView[]): Task[] {
  const tasks: Task[] = []
  /** The task each entry is in, and that each turn and actor did last, to join by. */
  const [byEntry, byTurn, byActor] = [new Map<string, Task>(), new Map<string, Task>(), new Map<string, Task>()]
  const ends = new Map<Task, number>()
  for (const e of [...entries].sort((a, b) => a.at - b.at)) {
    const turn = turnOf(e)
    const last = byActor.get(e.actor)
    const near = last && e.at - (ends.get(last) ?? 0) < PAUSE_MS
    const started = e.kind === 'run' ? byEntry.get(e.of?.[0] ?? '') : undefined
    let task = started ?? (turn === undefined ? (near ? last : undefined) : byTurn.get(turn))
    if (!task) {
      task = { id: e.id, entries: [] }
      tasks.push(task)
    }
    task.entries.push(e)
    ends.set(task, Math.max(ends.get(task) ?? 0, endOf(e)))
    byEntry.set(e.id, task)
    if (turn !== undefined) byTurn.set(turn, task)
    // What comes after a named task is over is its own.
    else byActor.set(e.actor, task)
  }
  return tasks.reverse()
}

/** One row of a task: an entry, or `looks`, how many times in a row an agent only looked. */
export type Step = { entry: ActivityView; looks?: undefined } | { entry: ActivityView; looks: number }

export function stepsOf(entries: readonly ActivityView[]): Step[] {
  const steps: Step[] = []
  const ran = startedRuns(entries)
  const calls = new Map(entries.map((e) => [e.id, e]))
  for (const each of entries) {
    // A call that only started runs is told by them, with the details it was asked for.
    if (each.outcome === 'done' && !each.changes?.length && ran.has(each.id)) continue
    const call = each.kind === 'run' ? calls.get(each.of?.[0] ?? '') : undefined
    const { args, agreed, within } = call ?? {}
    const entry = { ...each, ...(args !== undefined && { args }), ...(agreed && { agreed }), ...(within && { within }) }
    const last = steps.at(-1)
    if (isLook(entry) && last && isLook(last.entry)) steps[steps.length - 1] = { entry: last.entry, looks: (last.looks ?? 1) + 1 }
    else steps.push({ entry })
  }
  return steps
}

/** What a task cost: what its turn spent, its model's calls too, else what its entries did; a call's runs say its cost already. */
export function costOf(entries: readonly ActivityView[], turns: Readonly<Record<string, Cost[]>>): Cost[] {
  // An older page can still have an empty turn total when a charge arrives on a call or one of its runs.
  for (const entry of entries) {
    const turn = turnOf(entry)
    if (turn !== undefined && turns[turn]?.length) return turns[turn]
  }
  const billed = new Set<string>()
  for (const { kind, of, cost } of entries) if (kind === 'run' && of?.[0] && cost?.length) billed.add(of[0])
  return sumCosts(entries.flatMap((e) => (billed.has(e.id) ? [] : (e.cost ?? []))))
}

/** What of that its turn's model calls cost, which no line of it says. */
export function modelCostOf(entries: readonly ActivityView[], turns: Readonly<Record<string, Cost[]>>): Cost[] {
  const did = costOf(entries, {}).map(({ amount, currency }) => ({ amount: -amount, currency }))
  // Less than a millionth is what adding fractions leaves.
  return sumCosts([...costOf(entries, turns), ...did]).filter(({ amount }) => amount > 1e-6)
}

/** The calls whose runs are among `entries`, each with its own cost. */
export const startedRuns = (entries: readonly ActivityView[]): ReadonlySet<string | undefined> =>
  new Set(entries.flatMap((e) => (e.kind === 'run' ? [e.of?.[0]] : [])))

/** What a task did that can be undone, unless it was. */
const undoable = (e: ActivityView) => (e.kind === 'tool' || e.kind === 'edit') && !!e.changes?.length && !e.undone

/**
 * The revision of the undo history's step that is all `task` changed, and nothing else, for `undoStep`; undefined where
 * there is none. `entries` are the project's: another in the same step would be taken back with it.
 */
export function stepOf(task: Task, entries: readonly ActivityView[]): number | undefined {
  const mine = task.entries.filter(undoable)
  const step = mine[0]?.steps?.[0]?.id
  if (step === undefined || !mine.every((e) => e.steps?.length === 1 && e.steps[0]?.id === step)) return undefined
  const ids = new Set(mine.map((e) => e.id))
  const all = entries.flatMap((e) => (e.steps ?? []).flatMap(({ id, rev }) => (id === step ? [{ e, rev }] : [])))
  return all.every(({ e }) => ids.has(e.id)) ? Math.max(...all.map(({ rev }) => rev)) : undefined
}

/** A document undo cannot take back a library import, even if only some of its items made it. */
export const keptOutside = ({ outside, outcome, materialsKept }: ActivityView): boolean =>
  !!outside && (outcome === 'done' || !!materialsKept)

/** Whether all that `task` did was undone; a picture it made is not, as undo leaves it, but for one that went with the step. */
export const wasUndone = ({ entries }: Task): boolean =>
  entries.some((e) => e.undone) &&
  !entries.some((e) => undoable(e) || keptOutside(e) || (e.kind === 'run' && !!e.changes?.length && !e.undone))
