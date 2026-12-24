/** What a task came to, for 「任务结果」 and 活动: a line for each card, film record and setting it changed, worked out from 活动 alone. */
import { equal } from '@picreation/core'
import { joined, type ActivityChange, type ActivityValue, type ActivityView } from '@picreation/kernel/shared/activity'
import { SETTLED } from '@picreation/kernel/shared/api'
import { sumCosts } from '@picreation/kernel/shared/image'
import type { Cost } from '@picreation/plugin-api'
import type { State } from '../store'
import type { Task } from './tasks'

export interface Line {
  /** The card's or record's id; for a setting, its path. */
  id: string
  name: string
  setting?: true
  /** The entries that wrote to it, but for its runs, which no undo takes back. */
  entries: ActivityView[]
  /** What is other than it was before the task, but for the picture and whether the card came or went. */
  changes: ActivityChange[]
  /** What it showed before and shows since, where that changed. */
  picture?: { before?: ActivityValue; after?: ActivityValue }
  came?: 'new' | 'deleted'
  /** Its last run in the task. */
  run?: ActivityView
  /** A run of the task made a picture on it. */
  made: boolean
  /** What its runs cost. */
  cost: Cost[]
  /** All that `entries` did to it was undone. */
  undone: boolean
}

/** Whether what `entry` did to card `id` was taken back, by an undo of all of it or of that card, and not brought back since. */
function wasUndone(entry: ActivityView, id: string, travels: readonly ActivityView[]): boolean {
  const mine = travels.filter((e) => e.of?.includes(entry.id))
  if (!mine.length) return !!entry.undone
  return mine.find(({ targets }) => !targets || targets.some((target) => target.id === id))?.kind === 'undo'
}

/** Whether a change leaves things as they were. A text cut short may differ in what is not here, and one without values did change. */
const isNothing = ({ before, after }: ActivityChange) =>
  !!before && !!after && equal(before, after) && !('text' in before && before.length !== undefined)

const isPicture = (value: ActivityValue | undefined): value is { asset: string } => !!value && 'asset' in value

/** The lines of `task`, in the order it came to each; `all` are the project's entries, which say what was undone since. */
export function linesOf(task: Task, all: readonly ActivityView[]): Line[] {
  const travels = all.filter((e) => e.kind === 'undo' || e.kind === 'redo').sort((a, b) => b.at - a.at)
  const lines = new Map<string, Line>()
  const lineOf = (id: string, name = ''): Line => {
    const line = lines.get(id) ?? { id, name, entries: [], changes: [], made: false, cost: [], undone: false }
    line.name = name || line.name
    lines.set(id, line)
    return line
  }
  const names = new Map(task.entries.flatMap(({ targets = [] }) => targets.map(({ id, name }) => [id, name] as const)))
  for (const entry of task.entries) {
    const { kind, changes = [], targets = [], cost = [] } = entry
    if (kind === 'setting')
      for (const change of changes) {
        const line = Object.assign(lineOf(change.field), { setting: true as const })
        line.entries.push(entry)
        line.changes = joined(line.changes, [change])
      }
    else if (kind === 'run')
      for (const { id, name } of targets) {
        const line = lineOf(id, name)
        Object.assign(line, { run: entry, made: line.made || changes.length > 0, cost: sumCosts([...line.cost, ...cost]) })
        line.changes = joined(line.changes, changes)
      }
    else if ((kind === 'tool' || kind === 'edit') && changes.length)
      for (const id of new Set([...targets.map((target) => target.id), ...changes.flatMap(({ node }) => node ?? [])])) {
        const line = lineOf(id, names.get(id))
        line.entries.push(entry)
        line.changes = joined(
          line.changes,
          changes.filter(({ node }) => node === id),
        )
      }
  }
  return [...lines.values()].flatMap((line): Line[] => {
    const card = line.changes.find(({ field }) => field === 'card')
    const shown = line.changes.find(({ field }) => field === 'picture')
    // It made it and deleted it again.
    if (card && !card.before && !card.after) return []
    const before = [card?.before, shown?.before].find(isPicture)
    const after = card && !card.after ? undefined : [shown?.after, card?.after].find(isPicture)
    const changes = line.changes.filter((change) => change !== card && change !== shown && !isNothing(change))
    const came = !card || (card.before && card.after) ? undefined : card.after ? 'new' : 'deleted'
    const picture = equal(before, after) ? undefined : { ...(before && { before }), ...(after && { after }) }
    if (!came && !picture && !changes.length && !line.run) return []
    return [
      {
        ...line,
        changes,
        ...(came && { came }),
        ...(picture && { picture }),
        undone: line.entries.length > 0 && line.entries.every((entry) => wasUndone(entry, line.id, travels)),
      },
    ]
  })
}

/** Those of its entries an undo can take back: made since the project was opened. */
const reachable = ({ entries }: Line): string[] => entries.flatMap(({ id, steps }) => (steps?.length ? [id] : []))

/**
 * What an undo of card line `line` takes back, by the ids of its entries, or why there is none to offer; undefined where
 * it changed nothing that an undo is for, or that is undone.
 */
export function undoOf(
  line: Line,
  state: Pick<State, 'doc' | 'runs' | 'openRequests'>,
): { entries: string[] } | { why: string } | undefined {
  if (line.setting || !line.entries.length || line.undone) return undefined
  const isThere = !!state.doc.nodes[line.id]
  if (!isThere && line.came !== 'deleted') return undefined
  const entries = reachable(line)
  if (!entries.length) return { why: '项目关闭过，不能再撤销' }
  if (line.came !== 'new') return { entries }
  // The kernel keeps such a card whoever asks (`CommandBus`'s `held`).
  const request = state.openRequests.some(({ node, status }) => node === line.id && !SETTLED.has(status))
  if (request || state.runs.get(line.id)?.state === 'running') return { why: '正在生成' }
  return line.made ? { why: '有生成的图片，会保留' } : { entries }
}

/** How many of a task's cards and settings came to be done, how many failed to get their picture, and how many calls of it were not let through. */
export function countsOf({ entries }: Task, lines: readonly Line[]): { done: number; failed: number; refused: number } {
  const failed = lines.filter(hasFailed).length
  const refused = entries.filter((e) => e.kind === 'tool' && ['refused', 'declined', 'unanswered'].includes(e.outcome)).length
  return { done: lines.length - failed, failed, refused }
}

export const hasFailed = ({ run }: Line): boolean => run?.outcome === 'failed'
