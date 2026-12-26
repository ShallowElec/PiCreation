import type { ActivityView } from '@picreation/kernel/shared/activity'

/** Time to a real change, not to a proposed edit, a read or a successful tool with no effect. */
export function measure(entries: ActivityView[], turn: string, since: number) {
  const calls = entries
    .filter((e) => e.turn === turn && e.kind === 'tool')
    .map((e) => ({
      tool: e.tool,
      outcome: e.outcome,
      read: e.effect === 'read',
      changed: e.outcome === 'done' && !!e.changes?.some((change) => change.node),
      startMs: e.at - since,
      endMs: e.ms === undefined ? null : e.at + e.ms - since,
    }))
    .sort((a, b) => a.startMs - b.startMs)
  const completed = calls.flatMap((c) => (c.changed && c.endMs !== null ? [c.endMs] : []))
  const firstEditMs = completed.length ? Math.min(...completed) : null
  const readsBeforeEdit = calls.filter((c) => c.read && (firstEditMs === null || c.startMs < firstEditMs)).length
  return { firstEditMs, readsBeforeEdit, calls }
}
