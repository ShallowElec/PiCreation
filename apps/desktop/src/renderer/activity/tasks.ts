/** How 活动 groups what was done: a task an agent named, or what one agent or person did without a long pause. */
import type { Cost } from '@picreation/plugin-api'
import type { ActivityView } from '@picreation/kernel/shared/activity'
import { sumCosts } from '@picreation/kernel/shared/image'

/** How long nothing is done before what comes next is another task. */
const PAUSE_MS = 10 * 60_000

export const isAgent = ({ actor }: Pick<ActivityView, 'actor'>): boolean => actor.startsWith('agent:') || actor.startsWith('external:')

/** Something an agent looked at and nothing more, which a row counts together with those beside it. */
const isLook = (e: ActivityView) => e.kind === 'tool' && e.effect === 'read' && e.outcome === 'done'

/** When `e` ended, or was last heard of. */
export const endOf = (e: Pick<ActivityView, 'at' | 'ms'>): number => e.at + (e.ms ?? 0)

export interface Task {
  /** Its first entry's id, so it stays the same task while it grows. */
  id: string
  /** The oldest first. */
  entries: ActivityView[]
}

/** `entries` as tasks, the one begun last first. */
export function tasksOf(entries: readonly ActivityView[]): Task[] {
  const tasks: Task[] = []
  /** The task each entry is in, and that each turn and actor did last, to join by. */
  const [byEntry, byTurn, byActor] = [new Map<string, Task>(), new Map<string, Task>(), new Map<string, Task>()]
  for (const e of [...entries].sort((a, b) => a.at - b.at)) {
    // An agent's turn is one task however long it takes; an outside agent has one only where it named it.
    const turn = isAgent(e) && (e.task !== undefined || e.actor.startsWith('agent:')) ? e.turn : undefined
    const last = byActor.get(e.actor)
    const near = last && e.at - Math.max(...last.entries.map(endOf)) < PAUSE_MS
    const started = e.kind === 'run' ? byEntry.get(e.of?.[0] ?? '') : undefined
    let task = started ?? (turn === undefined ? (near ? last : undefined) : byTurn.get(turn))
    if (!task) {
      task = { id: e.id, entries: [] }
      tasks.push(task)
    }
    task.entries.push(e)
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
  for (const each of entries) {
    // A call that only started runs is told by them, with the details it was asked for.
    if (each.outcome === 'done' && !each.changes?.length && ranBy(entries, each)) continue
    const call = each.kind === 'run' ? entries.find((e) => e.id === each.of?.[0]) : undefined
    const entry = call?.args ? { ...each, args: call.args } : each
    const last = steps.at(-1)
    if (isLook(entry) && last && isLook(last.entry)) steps[steps.length - 1] = { entry: last.entry, looks: (last.looks ?? 1) + 1 }
    else steps.push({ entry })
  }
  return steps
}

/** What a task cost: what its turn spent, its model's calls too, else what its entries did; a call's runs say its cost already. */
export function costOf(entries: readonly ActivityView[], turns: Readonly<Record<string, Cost[]>>): Cost[] {
  const turn = entries.find(({ turn }) => turn !== undefined && turns[turn])?.turn
  return (turn !== undefined && turns[turn]) || sumCosts(entries.flatMap((e) => (ranBy(entries, e) ? [] : (e.cost ?? []))))
}

/** Whether what `e` ran is among `entries`, each with its own cost. */
export const ranBy = (entries: readonly ActivityView[], e: ActivityView): boolean =>
  e.kind !== 'run' && entries.some((r) => r.kind === 'run' && r.of?.[0] === e.id)

/** What a task did that can be undone, unless it was. */
const undoable = (e: ActivityView) => (e.kind === 'tool' || e.kind === 'edit') && !!e.changes?.length && !e.undone

/**
 * Whether undoing the project's newest step takes back all that `task` changed, and nothing else: that is its one step,
 * the project's last. `entries` are the project's, the newest first.
 */
export function undoesWhole(task: Task, entries: readonly ActivityView[]): boolean {
  const mine = task.entries.filter(undoable)
  const [first] = mine
  const oneStep = mine.length === 1 || (first?.turn !== undefined && mine.every((e) => e.turn === first.turn))
  const last = entries.find(undoable)
  return first !== undefined && oneStep && mine.some((e) => e.id === last?.id)
}

/** Whether all that `task` did was undone; a picture it made is not, as undo leaves it. */
export const wasUndone = ({ entries }: Task): boolean =>
  entries.some((e) => e.undone) && !entries.some((e) => undoable(e) || (e.kind === 'run' && !!e.changes?.length))
