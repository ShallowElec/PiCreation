import type { RunState } from '@picreation/kernel/shared/api'
import { describe, expect, it } from 'vitest'
import { settle, type Awaiting, type Now } from './awaiting'

const awaiting: Awaiting = { ids: ['a', 'b'], before: [1, 0], seen: new Set(['a', 'b']) }
/** Both pictures made one more result, nothing runs, and they are still the selection. */
const done: Now = { selection: new Set(['a', 'b']), runs: new Map(), results: () => 2, elsewhere: false }

describe('pictures made with several models', () => {
  it('compare once every run is over', () => {
    expect(settle(awaiting, done)).toEqual({ compare: ['a', 'b'] })
  })

  it.each([
    ['another picture is selected', { selection: new Set(['a']) }],
    ['the user turned to something else', { elsewhere: true }],
  ])('do not compare when %s', (_, change) => {
    expect(settle(awaiting, { ...done, ...change })).toBeNull()
  })

  it('wait while one still runs', () => {
    const runs = new Map<string, RunState>([['b', { node: 'b', state: 'running', kind: 'generate', progress: 0.5 }]])
    expect(settle(awaiting, { ...done, runs })).toEqual({ wait: awaiting })
  })

  it('wait for a run the page has not heard of yet, rather than taking it for over', () => {
    const unseen = { ...awaiting, seen: new Set(['a']) }
    expect(settle(unseen, { ...done, results: (id) => (id === 'a' ? 2 : 0) })).toEqual({ wait: unseen })
  })

  it('leave out a picture whose run failed, and compare none when fewer than two are left', () => {
    const runs = new Map<string, RunState>([['b', { node: 'b', state: 'failed', kind: 'generate', message: '显存不足' }]])
    expect(settle(awaiting, { ...done, runs, results: (id) => (id === 'a' ? 2 : 0) })).toBeNull()
  })
})
