import { describe, expect, it } from 'vitest'
import type { RunState } from './shared/api'
import { RunQueue, type Run } from './runs'

/** Runs that finish or fail only when the test says so. */
function controlled() {
  const pending = new Map<string, { resolve: () => void; reject: (e: Error) => void; preview: (png: Uint8Array) => void }>()
  const started: string[] = []
  const run =
    (node: string): Run =>
    (signal, _progress, preview) =>
      new Promise((resolve, reject) => {
        started.push(node)
        pending.set(node, { resolve, reject, preview })
        signal.addEventListener('abort', () => reject(new Error('aborted')))
      })
  return {
    run,
    started,
    finish: (node: string) => pending.get(node)?.resolve(),
    fail: (node: string, m: string) => pending.get(node)?.reject(new Error(m)),
    preview: (node: string, png: Uint8Array) => pending.get(node)?.preview(png),
  }
}

function queue(blocked: Record<string, string> = {}) {
  const ctl = controlled()
  const done: string[] = []
  let states: RunState[] = []
  const runs = new RunQueue({
    job: (node) =>
      blocked[node] ??
      ((signal, progress, preview) =>
        ctl
          .run(node)(signal, progress, preview)
          .then(() => void done.push(node))),
    changed: (s) => (states = s),
  })
  const settle = () => new Promise((r) => setTimeout(r, 0))
  return { runs, ctl, done, states: () => states, settle }
}

describe('RunQueue', () => {
  it('runs one node at a time in the order asked', async () => {
    const { runs, ctl, done, states, settle } = queue()
    runs.start(['a', 'b'])
    expect(ctl.started).toEqual(['a'])
    expect(states().map((s) => `${s.node}:${s.state}`)).toEqual(['a:running', 'b:queued'])
    ctl.finish('a')
    await settle()
    expect(done).toEqual(['a'])
    expect(ctl.started).toEqual(['a', 'b'])
  })

  it('does not queue a node twice', () => {
    const { runs, states } = queue()
    runs.start(['a', 'b', 'a', 'b'])
    expect(states()).toHaveLength(2)
  })

  it('reports why a node cannot run without running it', () => {
    const { runs, ctl, states } = queue({ a: '还没有描述' })
    runs.start(['a'])
    expect(ctl.started).toEqual([])
    expect(states()).toEqual([{ node: 'a', state: 'failed', message: '还没有描述' }])
  })

  it('keeps a failed run with its message until the node is started again', async () => {
    const { runs, ctl, states, settle } = queue()
    runs.start(['a'])
    ctl.fail('a', '显存不足')
    await settle()
    expect(states()).toEqual([{ node: 'a', state: 'failed', message: '显存不足' }])
    runs.start(['a'])
    expect(states()).toEqual([{ node: 'a', state: 'running', progress: 0 }])
  })

  it('cancels a running node without reporting a failure, and moves on', async () => {
    const { runs, ctl, done, states, settle } = queue()
    runs.start(['a', 'b'])
    runs.cancel('a')
    await settle()
    expect(done).toEqual([])
    expect(ctl.started).toEqual(['a', 'b'])
    expect(states()).toEqual([{ node: 'b', state: 'running', progress: 0 }])
  })

  it('keeps the newest preview of a run only while that run lasts, so a late one never reaches the next run', async () => {
    const { runs, ctl, states, settle } = queue()
    runs.start(['a', 'b'])
    ctl.preview('a', new Uint8Array([1]))
    ctl.preview('a', new Uint8Array([2]))
    expect(runs.preview('a')).toEqual(new Uint8Array([2]))
    expect(states()[0]).toMatchObject({ node: 'a', state: 'running', preview: 2 })
    ctl.finish('a')
    await settle()
    ctl.preview('a', new Uint8Array([3]))
    expect(runs.preview('a')).toBeNull()
    expect(runs.preview('b')).toBeNull()
    expect(states()[0]).toEqual({ node: 'b', state: 'running', progress: 0 })
  })
})
