/** What a task came to, for 「任务结果」 and 活动: a line for each card, film record and setting it changed, worked out from 活动 alone. */
import { equal } from '@picreation/core'
import { CANCELLED, joined, type ActivityChange, type ActivityValue, type ActivityView } from '@picreation/kernel/shared/activity'
import { SETTLED } from '@picreation/kernel/shared/api'
import { readImage, sumCosts } from '@picreation/kernel/shared/image'
import { stillOf } from '@picreation/kernel/shared/media'
import type { Cost } from '@picreation/plugin-api'
import type { State } from '../store'
import { isAgent, keptOutside, startedRuns, type Task } from './tasks'

export interface Line {
  /** The card's or record's id; for a setting, its path. */
  id: string
  name: string
  setting?: true
  /** What a call did outside the project, by the call's id: no undo takes it back. */
  outside?: true
  /** A foreground action outside the document, including a hint left for the person to act on. */
  call?: ActivityView
  /** The entries that wrote to it, but for its runs, which no undo takes back. */
  entries: ActivityView[]
  /** What is other than it was before the task, but for the picture and whether the card came or went. */
  changes: ActivityChange[]
  /** It was changed, and what was is not known, as an entry leaves out what is over its most. */
  unlisted?: true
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
  /** The undo left something as it is, which someone changed since. */
  kept?: true
}

/** Whether what `entry` did to card `id` was taken back, by an undo of all of it or of that card, and not brought back since; and whether that kept something. */
function undoneOf(entry: ActivityView, id: string, travels: readonly ActivityView[]): { undone: boolean; kept: boolean } {
  const mine = travels.filter((e) => e.of?.includes(entry.id))
  if (!mine.length) return { undone: !!entry.undone, kept: false }
  const last = mine.find(({ targets }) => !targets || targets.some((target) => target.id === id))
  return { undone: last?.kind === 'undo', kept: !!last?.kept?.includes(id) }
}

/** `changes` with those of the lines into one role as one, from all it was fed by to all it is. */
function byRole(changes: readonly ActivityChange[]): ActivityChange[] {
  const roles = Map.groupBy(changes, ({ line, field }) => (line === undefined ? undefined : field))
  return changes.flatMap((change): ActivityChange[] => {
    if (change.line === undefined) return [change]
    const all = roles.get(change.field)!
    const side = (when: 'before' | 'after') =>
      all.flatMap(({ [when]: value }) => (value && 'text' in value ? [value.text || '未命名'] : [])).join('、')
    const [was, is] = [side('before'), side('after')]
    // A line it drew and took away again leaves nothing on either side.
    if (all[0] !== change || (!was && !is)) return []
    return [
      {
        ...(change.node !== undefined && { node: change.node }),
        field: change.field,
        ...(was && { before: { text: was } }),
        ...(is && { after: { text: is } }),
      },
    ]
  })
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
  // Getting a handle isn't completing the job. Each job has its own row, even when the same call started several.
  const started = startedRuns(task.entries)
  for (const entry of task.entries) {
    const { kind, changes = [], targets = [], cost = [] } = entry
    if (kind === 'run' && entry.outside) {
      // A cut is where an export leads, not its identity: several jobs can export the same cut.
      Object.assign(lineOf(entry.id, entry.title), { outside: true, run: entry, cost })
      continue
    }
    if ((keptOutside(entry) || requestWord(entry) === '待你操作') && !started.has(entry.id)) {
      const { args } = entry
      const named = typeof args === 'object' && args !== null && 'name' in args && typeof args.name === 'string' ? `「${args.name}」` : ''
      Object.assign(lineOf(entry.id, `${entry.title}${named}`), { outside: true, call: entry })
    }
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
    const changes = byRole(line.changes.filter((change) => change !== card && change !== shown && !isNothing(change)))
    const came = !card || (card.before && card.after) ? undefined : card.after ? 'new' : 'deleted'
    const picture = equal(before, after) ? undefined : { ...(before && { before }), ...(after && { after }) }
    const unlisted = !came && !changes.length && line.entries.some(({ more }) => more)
    if (!came && !picture && !changes.length && !line.run && !line.outside && !unlisted) return []
    const undos = line.entries.map((entry) => undoneOf(entry, line.id, travels))
    const undone = undos.length > 0 && undos.every((each) => each.undone)
    return [
      {
        ...line,
        changes,
        ...(came && { came }),
        ...(unlisted && { unlisted }),
        ...(picture && { picture }),
        undone,
        ...(undone && undos.some(({ kept }) => kept) && { kept: true as const }),
      },
    ]
  })
}

/**
 * Where the picture that a run of the task took the place of is among the results of its card: `back` once the card shows it
 * again, else `at` while the card still shows the new one; undefined where neither holds, or there was none.
 */
export function pictureBefore({ id, picture }: Pick<Line, 'id' | 'picture'>, doc: State['doc']): { at: number; back: boolean } | undefined {
  const p = readImage(doc.nodes[id])
  if (!p || !picture?.before || !picture.after) return undefined
  const find = (value: ActivityValue) => p.results.findIndex((result) => 'asset' in value && stillOf(result) === value.asset)
  const [at, now] = [find(picture.before), find(picture.after)]
  if (at < 0 || now < 0 || at === now) return undefined
  return p.current === at ? { at, back: true } : p.current === now ? { at, back: false } : undefined
}

/**
 * Whether a picture may yet come for card `id`, for which the kernel keeps one an agent made, whoever asks (`CommandBus`'s
 * `held`): not from a platform that gave nothing, though what it charged is still to be told.
 */
export const isAwaited = ({ runs, openRequests }: Pick<State, 'runs' | 'openRequests'>, id: string): boolean =>
  runs.get(id)?.state === 'running' || openRequests.some(({ node, status, empty }) => node === id && !SETTLED.has(status) && !empty)

/**
 * Whether there is an undo of what a task did to the card of `line`: true, or why it is greyed; `delete` for a card the task
 * made that has a picture by now, which an undo keeps; undefined where the task changed nothing that an undo is for, or
 * that is undone.
 */
export function undoOf(line: Line, state: Pick<State, 'doc' | 'runs' | 'openRequests'>): true | 'delete' | { why: string } | undefined {
  if (line.setting || !line.entries.length || line.undone) return undefined
  const isThere = !!state.doc.nodes[line.id]
  if (!isThere && line.came !== 'deleted') return undefined
  if (line.came === 'new' && isAwaited(state, line.id)) return { why: '正在生成' }
  // Someone else may have made a picture on it since; one it came with goes with it.
  const wasEmpty = line.entries.some(({ changes = [] }) =>
    changes.some(({ node, field, after }) => node === line.id && field === 'card' && after && !isPicture(after)),
  )
  if (line.came === 'new' && (line.made || (wasEmpty && !!readImage(state.doc.nodes[line.id])?.results.length))) return 'delete'
  // Only what was done since the project was opened is in the undo history.
  return line.entries.some(({ steps }) => steps?.length) ? true : { why: '项目关闭过，不能再撤销' }
}

/**
 * What people did to `cards` and their lines, by the project's entries `all`, as far as it was not undone: which cards,
 * in which entries, and whether it is `unsure` that these are all, as an entry leaves out what is over its most. Where a
 * card lies is no work on it.
 */
export function workOn(cards: readonly string[], all: readonly ActivityView[], { edges }: State['doc']) {
  const works = all.filter((e) => !isAgent(e) && (e.kind === 'edit' || e.kind === 'run') && !e.undone)
  // Moves are the first to be left out (`atMost`): an entry that holds one has all else.
  const cut = works.filter(({ more, changes = [] }) => more && !changes.some(({ field }) => field === 'position'))
  const found = cards.map((id) => {
    const lines = Object.values(edges).filter((edge) => edge.from.node === id || edge.to.node === id)
    const isOf = ({ node, field, line }: ActivityChange) =>
      line === undefined ? node === id && field !== 'position' && field !== 'card' : lines.some((edge) => edge.id === line)
    const entries = works.filter(({ changes = [] }) => changes.some(isOf))
    // An entry names the card that a line leads to, not the one it comes from.
    const near = new Set([id, ...lines.map((edge) => edge.to.node)])
    return { id, entries, maybe: entries.length ? [] : cut.filter(({ targets = [] }) => targets.some((target) => near.has(target.id))) }
  })
  return {
    ids: found.flatMap(({ id, entries }) => (entries.length ? [id] : [])),
    unsure: found.some(({ maybe }) => maybe.length > 0),
    entries: found.flatMap(({ entries, maybe }) => [...entries, ...maybe]),
  }
}

export const hasFailed = ({ run, call }: Line): boolean =>
  call?.outcome === 'failed' || (run?.outcome === 'failed' && run.reason !== CANCELLED)

/** Whether what `entries` ran is over: made, failed or called off. */
export const hasSettled = (entries: readonly ActivityView[]): boolean =>
  !entries.some(({ kind, outcome }) => kind === 'run' && outcome === 'running')

/** How a run or outside action stands, for one that did not simply come to be done. */
export const runWord = (
  line: Line,
): '正在生成' | '进行中' | '待你操作' | '已暂停' | '已取消' | '失败' | '部分失败' | '没有做完' | undefined => {
  if (hasFailed(line)) return line.call ? '部分失败' : '失败'
  if (line.run?.outcome === 'running') return line.outside ? '进行中' : '正在生成'
  if (line.run?.outcome === 'unanswered' || line.call?.outcome === 'unanswered') return '待你操作'
  if (line.run?.outcome === 'paused') return '已暂停'
  if (line.run?.outcome === 'failed') return '已取消'
  return line.run?.outcome === 'unfinished' ? '没有做完' : undefined
}

/** The kernel amends the reason of a request, not its `unanswered` outcome. A later call uses the approval. */
export function requestWord({ kind, outcome, reason }: ActivityView) {
  if (kind !== 'tool' || outcome !== 'unanswered') return
  if (reason === '已允许' || reason === '询问已取消') return reason
  if (reason === '等待决定') return '待确认'
  if (reason === '已在等待决定') return '已有相同申请'
  if (reason === '已提示，等你操作') return '待你操作'
}

/** The first failed action stops the batch. Its line and the enclosing call report the same failure. */
function failedCalls(entries: readonly ActivityView[]): number {
  const failed = new Set<string>()
  for (const entry of entries) if (entry.kind === 'tool' && entry.outcome === 'failed') failed.add(entry.of?.[0] ?? entry.id)
  return failed.size
}

/** How many of a task's lines came to be done and how the others stand, then how many calls of it failed and were not let through. */
export function countsOf({ entries }: Task, lines: readonly Line[]): [label: string, count: number][] {
  const blocked = entries.filter(
    (e) => e.kind === 'tool' && (e.outcome === 'refused' || e.outcome === 'declined' || (e.outcome === 'unanswered' && !requestWord(e))),
  )
  // A partial import has a line for what was kept, but counts only as a call failure.
  const words = lines.map((line) => runWord(line) ?? '完成')
  const counts = ['完成', '正在生成', '进行中', '待你操作', '已暂停', '已取消', '失败', '没有做完'].map((word): [string, number] => [
    word,
    words.filter((each) => each === word).length,
  ])
  return [...counts, ['调用失败', failedCalls(entries)] as [string, number], ['被拦下', blocked.length] as [string, number]].filter(
    ([, count]) => count > 0,
  )
}

/** How many of a task's `lines` failed, and where it came to none, of its calls. */
export const failuresOf = ({ entries }: Task, lines: readonly Line[]): number =>
  lines.length ? lines.filter(hasFailed).length : failedCalls(entries)
