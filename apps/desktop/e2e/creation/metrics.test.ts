import { expect, it } from 'vitest'
import type { ActivityView } from '@picreation/kernel/shared/activity'
import { measure } from './metrics'

const edit: ActivityView = {
  id: 'write',
  kind: 'tool',
  turn: 'here',
  actor: 'agent:builtin',
  title: '修改',
  effect: 'edit',
  outcome: 'done',
  changes: [{ node: 'story/1', field: 'shots' }],
  at: 120,
  ms: 25,
}
const read: ActivityView = { ...edit, id: 'look', effect: 'read', at: 112, ms: 1, changes: undefined }

it('times the first completed change in this turn, even when the slowest call began first', () => {
  const events = [
    { ...read, at: 150 },
    edit,
    { ...edit, at: 105, ms: 200 },
    { ...edit, at: 104, ms: 1, turn: 'elsewhere' },
    read,
    { ...read, turn: 'elsewhere' },
  ]
  expect(measure(events, 'here', 100)).toMatchObject({ firstEditMs: 45, readsBeforeEdit: 1 })
})

it('never reports a first edit for a read-only, refused or no-op turn', () => {
  const result = measure([read, { ...edit, outcome: 'refused' }, { ...edit, changes: [] }], 'here', 100)
  expect(result).toMatchObject({ firstEditMs: null, readsBeforeEdit: 1 })
})
