import type { Cost } from '@picreation/plugin-api'
import { describe, expect, it, vi } from 'vitest'
import type { RunState } from './shared/api'
import type { NamedPlace } from './shared/places'
import type { Fix } from './gpu/fixes'
import { CLOUD_SLOTS, laneAt, LOCAL_LANE, RunFailure, RunQueue, type Aside, type ExecutionPlan, type Lane, type Run } from './runs'
import { callOf, chain, type Output, type Step } from './shared/steps'

const cloudLane = laneAt({ plugin: 'acme.cloud', cloud: true })
const machineLane = laneAt({ plugin: 'acme.engine', machine: 'm-1' })
const yuan = (amount: number): Cost => ({ amount, currency: 'CNY' })
/** Where a call goes on a platform, as a check names it. */
const place: NamedPlace = {
  backend: 'fal',
  name: 'fal',
  model: 'm',
  tier: 'high',
  card: { output: 'image', model: 'm', tier: 'high', width: 64, height: 64, duration: 5 },
  paid: {},
}

/** Runs that finish or fail only when the test says so. */
function controlled() {
  type Pending = { resolve: () => void; reject: (e: Error) => void; preview: (png: Uint8Array) => void; aside: Aside }
  const pending = new Map<string, Pending>()
  const started: string[] = []
  const run =
    (node: string): Run =>
    (signal, _progress, preview, aside) =>
      new Promise((resolve, reject) => {
        started.push(node)
        pending.set(node, { resolve, reject, preview, aside })
        signal.addEventListener('abort', () => reject(new Error('aborted')))
      })
  return {
    run,
    started,
    finish: (node: string) => pending.get(node)?.resolve(),
    fail: (node: string, m: string) => pending.get(node)?.reject(new Error(m)),
    preview: (node: string, png: Uint8Array) => pending.get(node)?.preview(png),
    /** Has `node`'s run ask the person, which goes on as `<node> again` once it may, and fails when it may not. */
    ask: (node: string) => {
      const answer = Promise.withResolvers<void>()
      const { aside, reject } = pending.get(node)!
      aside(() => answer.promise).then(() => void started.push(`${node} again`), reject)
      return { yes: answer.resolve, no: (m: string) => answer.reject(new Error(m)) }
    },
  }
}

function queue(blocked: Record<string, string> = {}, lanes: Record<string, Lane> = {}, reads: Record<string, string[]> = {}) {
  const ctl = controlled()
  const done: string[] = []
  let states: RunState[] = []
  const runs = new RunQueue({ changed: (s) => (states = s) })
  const plan = (node: string): ExecutionPlan | string =>
    blocked[node] ?? {
      run: (signal, progress, preview, aside) =>
        ctl
          .run(node)(signal, progress, preview, aside)
          .then(() => void done.push(node)),
      lane: lanes[node] ?? LOCAL_LANE,
      reads: reads[node] ?? [],
    }
  const settle = () => new Promise((r) => setTimeout(r, 0))
  return { runs, plan, ctl, done, states: () => states, settle }
}

describe('RunQueue', () => {
  it('runs one node at a time in the order asked', async () => {
    const { runs, plan, ctl, done, states, settle } = queue()
    runs.start(['a', 'b'], plan)
    expect(ctl.started).toEqual(['a'])
    expect(states().map((s) => `${s.node}:${s.state}`)).toEqual(['a:running', 'b:queued'])
    ctl.finish('a')
    await settle()
    expect(done).toEqual(['a'])
    expect(ctl.started).toEqual(['a', 'b'])
  })

  it('distinguishes a withdrawn first press from a later run, a collection and an in-flight cancellation', async () => {
    const { runs, plan, ctl } = queue()
    const origin = { actor: 'user' as const, account: 'owner', turn: 'take' }
    runs.hold(true)
    runs.start(['a'], plan, { origin })
    const first = runs.latest('a')!
    runs.cancel('a')
    expect(runs.where('a', first)).toEqual({ state: 'over', withdrawn: origin })
    runs.add('a', ctl.run('a'), LOCAL_LANE, origin)
    runs.cancel('a')
    expect(runs.where('a', first)).toEqual({ state: 'over' })
    expect(runs.where('a', runs.latest('a')!)).toEqual({ state: 'over' })
    runs.hold(false)
    runs.start(['a'], plan, { origin })
    runs.cancel('a')
    await runs.settled()
    expect(ctl.started).toEqual(['a'])
    expect(runs.where('a', runs.latest('a')!)).toEqual({ state: 'over' })
  })

  it('starts the runs behind a held run in its lane, and the held run only once it is let go', () => {
    const { runs, plan, ctl, states } = queue()
    runs.add('a', ctl.run('a'), LOCAL_LANE, undefined, undefined, { kind: 'generate' })
    runs.start(['b'], plan)
    expect([ctl.started, states().map((s) => [s.node, s.state, s.state === 'queued' && !!s.paused])]).toEqual([
      ['b'],
      [
        ['b', 'running', false],
        ['a', 'queued', true],
      ],
    ])
    runs.unpause(['a'])
    ctl.finish('b')
    return vi.waitUntil(() => ctl.started.includes('a'))
  })

  it('says that what a stopped run is on does not answer, and starts the next once that run has ended', async () => {
    const { runs, plan, ctl, states, settle } = queue()
    const ends = Promise.withResolvers<void>()
    let reason: unknown
    runs.add('a', (signal) => ends.promise.then(() => Promise.reject((reason = signal.reason) as Error)), LOCAL_LANE)
    runs.start(['b'], plan)
    const stop = new Error('cancelled')
    runs.unanswered(stop)
    expect(states()[0]).not.toHaveProperty('unanswered')
    runs.cancel('a', stop)
    runs.unanswered(stop)
    await settle()
    expect([states()[0], ctl.started]).toEqual([expect.objectContaining({ node: 'a', stopping: true, unanswered: true }), []])
    ends.resolve()
    await settle()
    expect([reason, states().map((s) => s.node), ctl.started]).toEqual([stop, ['b'], ['b']])
  })

  it('runs those behind a run that asks the person, which goes on in the next free place once answered', async () => {
    const { runs, plan, ctl, states, settle } = queue()
    runs.start(['a', 'b', 'c'], plan)
    const asked = ctl.ask('a')
    expect(ctl.started).toEqual(['a', 'b'])
    expect(states()[0]).toMatchObject({ node: 'a', state: 'running', phase: '等待确认', asking: true })
    asked.yes()
    await settle()
    expect(ctl.started).toEqual(['a', 'b'])
    expect(states()[0]).toEqual({ node: 'a', state: 'running', kind: 'generate', progress: 0, phase: '排队中' })
    ctl.finish('b')
    await settle()
    expect(ctl.started).toEqual(['a', 'b', 'a again'])
    ctl.finish('a')
    await settle()
    expect(ctl.started).toEqual(['a', 'b', 'a again', 'c'])
  })

  it('goes on past a run whose picture waits for the person’s answer, which starts once that is made', async () => {
    const { runs, plan, ctl, states, settle } = queue({}, {}, { b: ['a'], c: ['b'] })
    runs.start(['a', 'b', 'c', 'd'], plan)
    const asked = ctl.ask('a')
    expect(ctl.started).toEqual(['a', 'd'])
    expect(states().flatMap((s) => (s.state === 'queued' && s.held ? [s.node] : []))).toEqual(['b', 'c'])
    ctl.finish('d')
    asked.yes()
    await settle()
    ctl.finish('a')
    await settle()
    expect(ctl.started).toEqual(['a', 'd', 'a again', 'b'])
  })

  it('fails a run whose question got a no at once, while the run in its place goes on', async () => {
    const { runs, plan, ctl, states, settle } = queue()
    runs.start(['a', 'b', 'c'], plan)
    ctl.ask('a').no('没有同意')
    await settle()
    expect([ctl.started, states().map((s) => [s.node, s.state])]).toEqual([
      ['a', 'b'],
      [
        ['b', 'running'],
        ['c', 'queued'],
        ['a', 'failed'],
      ],
    ])
  })

  it('ends a run cancelled after its answer, as it waits for a free place', async () => {
    const { runs, plan, states, settle } = queue()
    runs.add('a', (_signal, _progress, _preview, aside) => aside(async () => undefined), LOCAL_LANE)
    runs.start(['b'], plan)
    await settle()
    expect(states().map((s) => s.node)).toEqual(['a', 'b'])
    runs.cancel('a')
    await settle()
    expect(states().map((s) => s.node)).toEqual(['b'])
  })

  it('starts a cloud run queued behind local runs before the first local run ends', () => {
    const { runs, plan, ctl, states } = queue({}, { d: laneAt({ plugin: 'acme.cloud', cloud: true }) })
    runs.start(['a', 'b', 'c', 'd'], plan)
    expect(ctl.started).toEqual(['a', 'd'])
    expect(states().find((s) => s.node === 'd')).toMatchObject({ state: 'running', lane: { id: 'cloud:acme.cloud', slots: CLOUD_SLOTS } })
  })

  it('starts a cloud run that reads a picture a local run is making once that run ends, and the cloud runs after it then', async () => {
    const cloud = laneAt({ plugin: 'acme.cloud', cloud: true })
    const { runs, plan, ctl, settle } = queue({}, { b: cloud, c: cloud }, { b: ['a'] })
    runs.start(['a', 'b', 'c'], plan)
    expect(ctl.started).toEqual(['a'])
    ctl.finish('a')
    await settle()
    expect(ctl.started).toEqual(['a', 'b', 'c'])
  })

  it.each([
    ['a cloud run reading a local run’s picture is', LOCAL_LANE, cloudLane, true],
    ['a cloud run reading the picture of the cloud run ahead of it is', cloudLane, cloudLane, true],
    ['a machine’s run reading the picture of the run ahead of it on that machine is not', machineLane, machineLane, false],
  ])('%s held by that run, as its lane does not say when it starts', (_, upstream, lane, held) => {
    const { runs, plan, states } = queue({}, { a: upstream, b: lane }, { b: ['a'] })
    runs.start(['a', 'b'], plan)
    const b = states().find((s) => s.node === 'b')
    expect([b?.state, b !== undefined && 'held' in b]).toEqual(['queued', held])
  })

  it('starts a cloud run that reads a picture once that picture’s queued run is cancelled', async () => {
    const { runs, plan, ctl, settle } = queue({}, { c: laneAt({ plugin: 'acme.cloud', cloud: true }) }, { c: ['b'] })
    runs.start(['a', 'b', 'c'], plan)
    runs.cancel('b')
    await settle()
    expect(ctl.started).toEqual(['a', 'c'])
  })

  it.each([
    ['a remote machine', { plugin: 'acme.engine', machine: 'm-1' }, 1],
    ['a cloud platform', { plugin: 'acme.cloud', cloud: true }, CLOUD_SLOTS],
  ])('runs the runs of one lane, on %s, as many at once as it takes and the rest in order', async (_, backend, slots) => {
    const lane = laneAt(backend)
    const nodes = ['a', 'b', 'c', 'd']
    const { runs, plan, ctl, settle } = queue({}, Object.fromEntries(nodes.map((n) => [n, lane])))
    runs.start(nodes, plan)
    expect(ctl.started).toEqual(nodes.slice(0, slots))
    ctl.finish('a')
    await settle()
    expect(ctl.started).toEqual(nodes.slice(0, slots + 1))
  })

  it('plans a node only once while it is queued or running', () => {
    const { runs, plan, states } = queue()
    const admitted: string[] = []
    const prepare = (node: string) => {
      admitted.push(node)
      return plan(node)
    }
    runs.start(['a', 'b', 'a', 'b'], prepare)
    runs.start(['a', 'b'], prepare)
    expect(admitted).toEqual(['a', 'b'])
    expect(states()).toHaveLength(2)
  })

  it('reports why a node cannot run without running it', () => {
    const { runs, plan, ctl, states } = queue({ a: '还没有描述' })
    runs.start(['a'], plan)
    expect(ctl.started).toEqual([])
    expect(states()).toEqual([{ node: 'a', state: 'failed', kind: 'generate', message: '还没有描述' }])
  })

  it('keeps a failed run with its message until the node is started again', async () => {
    const { runs, plan, ctl, states, settle } = queue()
    runs.start(['a'], plan)
    ctl.fail('a', '显存不足')
    await settle()
    expect(states()).toEqual([{ node: 'a', state: 'failed', kind: 'generate', message: '显存不足' }])
    runs.start(['a'], plan)
    expect(states()).toEqual([{ node: 'a', state: 'running', kind: 'generate', progress: 0 }])
  })

  it('says which lane a failed run was in', async () => {
    const { runs, plan, ctl, states, settle } = queue({}, { a: cloudLane })
    runs.start(['a'], plan)
    ctl.fail('a', '额度不足')
    await settle()
    expect([states(), runs.failures()]).toMatchObject([[{ state: 'failed', lane: cloudLane }], [{ lane: cloudLane }]])
  })

  it.each(['generate', 'steps'] as const)('says a %s run is one while it waits and runs', (kind) => {
    const { runs, plan, states } = queue()
    runs.start(['a', 'b'], plan, { kind })
    expect(states().map((s) => [s.state, s.kind])).toEqual([
      ['running', kind],
      ['queued', kind],
    ])
  })

  it.each(['generate', 'steps'] as const)('says a failed run was a %s run', async (kind) => {
    const { runs, plan, ctl, states, settle } = queue()
    runs.start(['a'], plan, { kind })
    ctl.fail('a', '显存不足')
    await settle()
    expect(states()).toEqual([expect.objectContaining({ state: 'failed', kind })])
  })

  it('lists what a failed run may do for money, by trying it again and besides, also after a restart', async () => {
    const { runs, states, settle } = queue()
    const retry = { cost: { amount: 0.04, currency: 'USD' }, places: {} }
    const instead = { to: 'fal', places: {} }
    runs.add('a', () => Promise.reject(new RunFailure('「fal」已涨价', { retry, instead })), LOCAL_LANE)
    await settle()
    const again = queue()
    for (const failure of runs.failures()) again.runs.restore(failure)
    const listed = [{ node: 'a', state: 'failed', kind: 'generate', message: '「fal」已涨价', retry, instead }]
    expect([states(), again.states()]).toEqual([listed, listed])
  })

  it('a failed run of edit steps keeps how far it was asked to go, for its fix too, also after a restart', async () => {
    const free: Fix = { label: '释放显存', action: { kind: 'free', plugin: 'other' } }
    const run = () => Promise.reject(new RunFailure('显存不足', { fixes: [free] }))
    const runs = new RunQueue({ changed: () => {} })
    runs.start(['a'], () => ({ run, lane: LOCAL_LANE, reads: [] }), { kind: 'steps', until: 's1' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    const again = queue()
    for (const failure of runs.failures()) again.runs.restore(failure)
    expect([runs.states(), again.states()]).toMatchObject([[{ state: 'failed', until: 's1' }], [{ state: 'failed', until: 's1' }]])
    expect(runs.fix('a', 0)).toEqual({ kind: 'steps', until: 's1', fix: free })
  })

  it('a fix of a run that was for more results of a step runs that step again, though it is current', async () => {
    const free: Fix = { label: '释放显存', action: { kind: 'free', plugin: 'other' } }
    const run = () => Promise.reject(new RunFailure('显存不足', { fixes: [free] }))
    const step = { id: 's1', on: true, kind: 'test.steps:x', version: 1, settings: {} }
    const made = { asset: '2.png', width: 4, height: 4, made: { input: '1.png', step: callOf(step) } }
    const steps = () => chain('1.png', [step], { s1: made })
    const runs = new RunQueue({ changed: () => {}, steps })
    runs.start(['a'], () => ({ run, lane: LOCAL_LANE, reads: [] }), { kind: 'steps', until: 's1' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(runs.fix('a', 0)).toEqual({ kind: 'steps', until: 's1', again: true, fix: free })
  })

  it.each([
    [
      'ends for one that goes where it offers instead, which begins after it',
      { s: { places: { 'instruct-edit': place }, cost: [] } },
      'queued',
      ['waits', 'ended', 'a'],
    ],
    ['goes on for any other press', { s: { places: { 'instruct-edit': null, upscale: place }, cost: [] } }, 'running', ['waits']],
  ])('a run that waits for an engine %s', async (_, shown, state, order) => {
    const began: string[] = []
    const waits = { why: '正在等待引擎启动', instead: { to: 'fal', places: { 'instruct-edit': place } } }
    const waiting: Run = (signal, progress) => {
      began.push('waits')
      progress({ fraction: 0, waits })
      return new Promise((_resolve, reject) =>
        signal.addEventListener('abort', () =>
          setTimeout(() => {
            began.push('ended')
            reject(new Error('cancelled'))
          }),
        ),
      )
    }
    const goes: Run = async () => void began.push('a')
    // Two at once, as at a platform, so its lane alone does not hold the new one back.
    const runs = new RunQueue({ changed: () => {} })
    const lane = { id: 'cloud:fal', slots: 2 }
    runs.add('a', waiting, lane)
    runs.start(['a'], () => ({ run: goes, lane, reads: [] }), { kind: 'steps', shown })
    expect(runs.states()).toEqual([expect.objectContaining({ node: 'a', state })])
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(began).toEqual(order)
  })

  it('keeps the category of a failed run and what its engine said on screen and across a restart without replaying its fixes', async () => {
    const { runs, states, settle } = queue()
    const free: Fix = { label: '释放显存', action: { kind: 'free', plugin: 'other' } }
    runs.add(
      'a',
      () => Promise.reject(new RunFailure('显存不足', { fixes: [free], code: 'out_of_memory', detail: 'CUDA oom' })),
      LOCAL_LANE,
    )
    await settle()
    expect(states()[0]).toMatchObject({ code: 'out_of_memory', detail: 'CUDA oom', fixes: [{ label: free.label }] })
    const next = queue()
    for (const failure of runs.failures()) next.runs.restore(failure)
    expect(next.states()).toEqual([
      { node: 'a', state: 'failed', kind: 'generate', message: '显存不足', code: 'out_of_memory', detail: 'CUDA oom' },
    ])
  })

  it.each([
    ['', false, '磁盘空间不足，腾出空间后重试'],
    [' of a server, whose owner is to make room', true, '服务器磁盘空间不足，请所有者腾出空间'],
  ])(
    'says that the disk%s is full where a run fails on that, not the system’s words, which name a file',
    async (_, accountNeeded, message) => {
      const full = Object.assign(new Error("ENOSPC: no space left on device, write '/home/me/x.png'"), { code: 'ENOSPC' })
      const runs = new RunQueue({ changed: () => undefined, accountNeeded })
      const run = () => Promise.reject(full)
      runs.start(['a'], () => ({ run, lane: LOCAL_LANE, reads: [] }), { origin: { actor: 'user', account: 'bob' } })
      await vi.waitUntil(() => runs.states()[0]?.state === 'failed')
      expect(runs.states()).toMatchObject([{ message }])
    },
  )

  it('lists the fixes a failure comes with by their labels, and keeps their actions until the node runs again', async () => {
    const { runs, plan, states, settle } = queue()
    const free: Fix = { label: '释放「ComfyUI」占用的 3.0 GB 并重试', action: { kind: 'free', plugin: 'picreation.backend-comfyui' } }
    const smaller: Fix = { label: '改为 832×832 后重试', action: { kind: 'recipe', recipe: { width: 832, height: 832 } } }
    runs.add('a', () => Promise.reject(new RunFailure('显存不足', { fixes: [free, smaller] })), LOCAL_LANE)
    await settle()
    // What the run had made is of another recipe than the smaller one, so that makes all of them.
    const fixes = [
      { label: free.label, runs: 'left' },
      { label: smaller.label, runs: 'all' },
    ]
    expect(states()).toEqual([{ node: 'a', state: 'failed', kind: 'generate', message: '显存不足', fixes }])
    expect(runs.fix('a', 0)).toEqual({ kind: 'generate', fix: free })
    runs.start(['a'], plan)
    expect(runs.fix('a', 0)).toBeUndefined()
  })

  it.each([
    ['the GPU memory in use', { vram: { usedBytes: 14 * 2 ** 30, totalBytes: 16 * 2 ** 30 } }, 'generate'],
    ['the remote machine it is on', { machine: 'm-aaaaaaaaaa' }, 'generate'],
    [
      'the edit step it is on, as a run of steps once a generation reaches its picture’s steps',
      { step: { id: 's', index: 1, count: 2 } },
      'steps',
    ],
  ] as const)('shows %s that a running run reports with its progress', (_, reported, kind) => {
    const { runs, states } = queue()
    runs.add(
      'a',
      (_signal, progress) => {
        progress({ fraction: 0.5, ...reported })
        return new Promise(() => undefined)
      },
      LOCAL_LANE,
    )
    expect(states()).toEqual([{ node: 'a', state: 'running', kind, progress: 0.5, ...reported }])
  })

  it('does not say all is done of a run still under way whose engine does, as while its picture is decoded and stored', () => {
    const { runs, states } = queue()
    const decoding: Run = (_signal, progress) => {
      progress({ fraction: 1, phase: '生成中' })
      return new Promise(() => undefined)
    }
    runs.add('a', decoding, LOCAL_LANE)
    expect(states()).toEqual([{ node: 'a', state: 'running', kind: 'generate', progress: 0.99, phase: '生成中' }])
  })

  it('cancels a running node without reporting a failure, and moves on', async () => {
    const { runs, plan, ctl, done, states, settle } = queue()
    runs.start(['a', 'b'], plan)
    runs.cancel('a')
    await settle()
    expect(done).toEqual([])
    expect(ctl.started).toEqual(['a', 'b'])
    expect(states()).toEqual([{ node: 'b', state: 'running', kind: 'generate', progress: 0 }])
  })

  it.each([
    [
      "leaves an estimate for a cancelled run off the node's next run",
      async (runs: RunQueue, first: Run, next: Run, settle: () => Promise<unknown>) => {
        runs.add('a', first, LOCAL_LANE)
        runs.cancel('a')
        await settle()
        runs.add('a', next, LOCAL_LANE)
        runs.estimated(first, yuan(1))
      },
      undefined,
    ],
    [
      'keeps what a run has spent when its estimate arrives late',
      async (runs: RunQueue, first: Run) => {
        runs.add('a', first, LOCAL_LANE)
        runs.spent(first, yuan(0.2))
        runs.estimated(first, yuan(1))
      },
      yuan(0.2),
    ],
    [
      'adds to what a run has spent what its edit steps are to cost, also when that is told late',
      async (runs: RunQueue, first: Run) => {
        runs.add('a', first, LOCAL_LANE)
        runs.spent(first, yuan(0.25))
        runs.estimated(first, yuan(1), { after: yuan(0.5) })
      },
      yuan(0.75),
    ],
  ])('%s', async (_, steps, cost) => {
    const { runs, ctl, states, settle } = queue()
    await steps(runs, ctl.run('a'), ctl.run('a'), settle)
    expect(states().find((s) => s.node === 'a')).toEqual({
      node: 'a',
      state: 'running',
      kind: 'generate',
      progress: 0,
      ...(cost ? { cost } : {}),
    })
  })

  it('keeps the newest preview of a run only while that run lasts, so a late one never reaches the next run', async () => {
    const { runs, plan, ctl, states, settle } = queue()
    runs.start(['a', 'b'], plan)
    ctl.preview('a', new Uint8Array([1]))
    ctl.preview('a', new Uint8Array([2]))
    expect(runs.preview('a')).toEqual(new Uint8Array([2]))
    expect(states()[0]).toMatchObject({ node: 'a', state: 'running', preview: 2 })
    ctl.finish('a')
    await settle()
    ctl.preview('a', new Uint8Array([3]))
    expect(runs.preview('a')).toBeNull()
    expect(runs.preview('b')).toBeNull()
    expect(states()[0]).toEqual({ node: 'b', state: 'running', kind: 'generate', progress: 0 })
  })

  it.each([
    ['a generation that failed, once what its node is made from changes, and again once it is back', 'generate', [true, false, true]],
    ['a failure of edit steps, whatever the node is made from', 'steps', [true, true, true]],
  ] as const)('lists %s', async (_, kind, listed) => {
    let made = { prompt: '猫' }
    const lists: boolean[] = []
    const runs = new RunQueue({
      changed: (s) => lists.push(s.some((r) => r.state === 'failed')),
      madeFrom: () => made,
    })
    const run = () => Promise.reject(new Error('平台拒绝了提示词'))
    runs.start(['a'], () => ({ run, lane: LOCAL_LANE, reads: [] }), { kind })
    await new Promise((r) => setTimeout(r, 0))
    const shown = () => runs.states().some((r) => r.state === 'failed')
    const seen = [shown()]
    made = { prompt: '狗' }
    runs.recheck()
    seen.push(shown())
    made = { prompt: '猫' }
    runs.recheck()
    seen.push(shown())
    expect({ seen, told: lists.at(-1) }).toEqual({ seen: listed, told: listed.at(-1) })
  })

  it('lists a failed generation while its node is made from what its run said as it started, not as it was queued', async () => {
    let made = '猫的参考'
    const runs = new RunQueue({
      changed: () => undefined,
      madeFrom: () => made,
    })
    const run: Run = async () => {
      runs.madeFrom(run, '新猫的参考')
      throw new Error('显存不足')
    }
    runs.start(['b'], () => ({ run, lane: LOCAL_LANE, reads: [] }))
    made = '新猫的参考'
    await new Promise((r) => setTimeout(r, 0))
    expect(runs.states()).toEqual([{ node: 'b', state: 'failed', kind: 'generate', message: '显存不足' }])
  })

  describe('a failure of edit steps', () => {
    const picture = `${'a'.repeat(64)}.png`
    const step = (background: string): Step => ({ id: 's', on: true, kind: 'acme.matte:cut', version: 1, settings: { background } })
    const before = { now: step('透明'), outputs: {} as Record<string, Output> }
    const made = (s: Step): Record<string, Output> => ({
      s: { asset: `${'b'.repeat(64)}.png`, width: 64, height: 48, made: { input: picture, step: callOf(s) } },
    })

    it.each([
      ['one refused before it reached a step while a step is out of date', true, () => ({ now: before.now, outputs: made(before.now) })],
      ['one that stopped on a step while that step keeps its settings', false, () => ({ now: step('白色'), outputs: {} })],
    ] as const)('lists %s, and again once an undo puts it back', async (_, refused, change) => {
      let doc = before
      const lists: boolean[] = []
      const runs = new RunQueue({
        changed: (s) => lists.push(s.some((r) => r.state === 'failed')),
        steps: () => chain(picture, [doc.now], doc.outputs),
      })
      const run = () =>
        Promise.reject(new RunFailure('演示引擎只能读取 PNG 图片', { step: { id: 's', input: picture, call: callOf(before.now) } }))
      const plan = () => (refused ? '编辑步骤不能用于声音' : { run, lane: LOCAL_LANE, reads: [] })
      runs.start(['a'], plan, { kind: 'steps' })
      await new Promise((r) => setTimeout(r, 0))
      const shown = () => runs.states().some((r) => r.state === 'failed')
      const seen = [shown()]
      doc = change()
      runs.recheck()
      seen.push(shown())
      doc = before
      runs.recheck()
      seen.push(shown())
      expect({ seen, told: lists.at(-1) }).toEqual({ seen: [true, false, true], told: true })
    })
  })
})
