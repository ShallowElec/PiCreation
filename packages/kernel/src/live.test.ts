import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { callUnderWay, CallRecord } from './activity'
import { AgentColours } from './agentColours'
import { Live, OVER_MS, SILENT_MS, stoppedOf, TELL_MS } from './live'
import type { Session } from './session'
import type { ModeSet } from './shared/agentMode'
import { COLOURS } from './shared/live'

const person = { actor: 'user:lin', account: 'lin', accountName: '小林' } as const
const codex = { actor: 'external:codex', name: 'Codex' } as const

/** The parts of an open project that say what its agents do. */
function project() {
  const runs: { node: string; state: 'running' | 'queued'; paused?: true; origin: { actor: string; turn?: string; call?: string } }[] = []
  const paid: { id: string; node: string; status: string; charged?: true }[] = []
  const cancelled: string[] = []
  const ledger: { at: number; actor: string; call: string; targets: string[]; cost: { amount: number; currency: string }[] }[] = []
  /** The pictures its agents have made, by agent or by call and card, and what its activity has of a person's stops. */
  const made = new Map<string, number>()
  const activity = new Map<string, object>()
  /** While set, a run called off goes on ending, as one does that waits for its platform. */
  const slow = { ending: false }
  const session = {
    bus: { document: { nodes: { a: { params: { name: '灯塔' } }, b: { params: { name: '渡轮' } } } } },
    runs: {
      states: () => runs,
      origin: (node: string) => runs.find((r) => r.node === node)?.origin,
      latest: () => 1,
      listen: () => () => undefined,
      cancel: (node: string) => {
        cancelled.push(node)
        if (slow.ending) return
        runs.splice(
          runs.findIndex((r) => r.node === node),
          1,
        )
      },
    },
    ledger: { listen: () => undefined, spent: () => [], turn: () => ({ total: [] }), runs: () => ledger },
    generated: (by: string, node?: string) => made.get(node === undefined ? by : `${by} ${node}`) ?? 0,
    activity: {
      add: (entry: { id: string }) => activity.set(entry.id, entry),
      newest: () => [...activity.values()].reverse(),
      amend: (id: string, more: object) => activity.set(id, { ...activity.get(id), ...more }),
    },
    paidRequests: () => paid,
    colours: new AgentColours(),
  } as unknown as Session
  let told = 0
  const kept = vi.fn<(account: string, id: string, at: number | null) => Promise<void>>(async () => undefined)
  const downloads = new Set<string>()
  /** The files of one download, for a model of several. */
  const folder: string[] = []
  let open = session
  const live = new Live({
    open: () => open,
    emit: () => (told += 1),
    keepStopped: (account, id, at) => kept(account, id, at),
    downloads: {
      underWay: (id) => downloads.has(id),
      filesOf: (id) => (folder.includes(id) ? folder : [id]),
      cancel: (id) => downloads.delete(id),
    },
  })
  const call = (id: string, title: string, given: string[] = [], caller: Parameters<Live['began']>[0] = codex) => {
    const record = new CallRecord(id)
    record.given = given
    return { record, over: live.began(caller, session, record, title) }
  }
  /** Another project is opened, with nothing in it. */
  const elsewhere = () => (open = { ...session, paidRequests: () => [], runs: { ...session.runs, states: () => [] } } as unknown as Session)
  /** `caller` has file `id` downloaded: `queued` for it, or asked for once more. */
  const fetch = (id: string, caller?: Parameters<Live['began']>[0], queued = true) => {
    const { record, over } = call(`fetch ${id}`, '下载模型到模型库', [], caller)
    downloads.add(id)
    callUnderWay.run(record, () => live.downloadAsked(id, queued))
    over()
  }
  return {
    kept,
    made,
    ledger,
    activity,
    elsewhere,
    downloads,
    folder,
    fetch,
    slow,
    live,
    session,
    runs,
    paid,
    cancelled,
    call,
    told: () => told,
  }
}

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

it('takes back what an agent asked here before it was last stopped elsewhere, as its next call comes, and nothing it asked since nor a no', () => {
  const { live, session } = project()
  const gone: string[] = []
  const asked = [
    { id: 'before', who: 'external:codex', at: 5 },
    { id: 'since', who: 'external:codex', at: 6 },
    { id: 'another', who: 'external:other', at: 5 },
    { id: 'refused', who: 'external:codex', at: 5, answer: { yes: false } },
  ]
  const withdraw = async (which: (q: { who: string; at: number }, line: object) => boolean) =>
    void gone.push(...asked.filter((q) => which(q, q)).map((q) => q.id))
  Object.assign(session, { questions: { withdraw, waiting: () => [] } })
  live.signal({ ...codex, lastStop: 5 }, session)
  live.signal({ ...codex, lastStop: 5 }, session)
  expect(gone).toEqual(['before'])
  expect([live.stoppedSince('external:codex', 5), live.stoppedSince('external:codex', 6)]).toEqual([true, false])
  live.heardStopped(codex, 7)
  expect(gone).toEqual(['before', 'before', 'since'])
})

it('says an agent is at one place at a time: the card its newest call wrote to last', () => {
  const { live, call } = project()
  call('1', '移动', ['a', 'b'])
  expect(live.list()[0]?.step).toEqual({ id: '1', title: '移动', at: 'canvas', target: { id: 'a', name: '灯塔' }, more: 1 })
  call('2', '修改').record.wrote({ targets: [{ id: 'b', name: '渡轮' }], changes: [] })
  expect(live.list()[0]?.step).toEqual({ id: '2', title: '修改', at: 'canvas', target: { id: 'b', name: '渡轮' } })
})

it('says what an agent has made once its call is over, with how many more', () => {
  const { live, call, runs } = project()
  runs.push({ node: 'b', state: 'queued', origin: codex }, { node: 'a', state: 'running', origin: codex })
  call('1', '开始生成').over()
  expect(live.list()[0]).toMatchObject({ runs: 2, step: { title: '正在生成', target: { id: 'a' }, more: 1 } })
})

it('says of a picture that only waits for its turn that it is queued', () => {
  const { live, call, runs } = project()
  runs.push({ node: 'a', state: 'queued', origin: codex })
  call('1', '开始生成').over()
  expect(live.list()[0]?.step?.title).toBe('排队中')
})

it('no longer lists an agent that said its task is done, once what it started is over, unless it goes on', () => {
  const { live, call, runs } = project()
  runs.push({ node: 'a', state: 'running', origin: codex })
  const done = () => {
    const { over } = call('1', '完成任务')
    live.taskEnded(codex.actor, 't')
    over()
  }
  done()
  expect(live.list()).toHaveLength(1)
  runs.pop()
  expect(live.list()).toEqual([])
  done()
  call('2', '移动').over()
  expect(live.list()).toHaveLength(1)
})

it('still lists an agent that said one of its two tasks is done', () => {
  const { live, call } = project()
  const { over } = call('1', '开始任务')
  for (const [title, turn] of [
    ['夜景', 't1'],
    ['海浪', 't2'],
  ] as const)
    live.taskBegan(codex.actor, title, turn)
  over()
  live.taskEnded(codex.actor, 't1')
  expect(live.list()).toHaveLength(1)
  live.taskEnded(codex.actor, 't2')
  expect(live.list()).toEqual([])
})

it('gives agents at work together a colour each while there are any, and hands on that of one that left', () => {
  const { live, call } = project()
  const agent = (n: number) => call(`${n}`, '移动', [], { actor: `external:${n}`, name: `${n}` })
  const colours = () => new Map(live.list().map((a) => [a.name, a.colour]))
  const agents = [0, 1, 2, 3, 4, 5].map(agent)
  expect(new Set(colours().values()).size).toBe(COLOURS)
  const free = colours().get('2')
  agents[2]!.over()
  vi.advanceTimersByTime(OVER_MS)
  live.list()
  agent(6)
  expect(colours().get('6')).toBe(free)
})

it('puts the agent that waits for an answer first', () => {
  const { live, call } = project()
  call('1', '删除', ['a']).record.asked('q')
  vi.advanceTimersByTime(5)
  call('2', '移动', ['b'], { actor: 'external:claude', name: 'Claude Code' })
  expect(live.list().map((a) => [a.name, a.waiting])).toEqual([
    ['Codex', 'q'],
    ['Claude Code', undefined],
  ])
})

it('puts an agent with something under way before one between two calls', () => {
  const { live, call } = project()
  call('1', '移动')
  vi.advanceTimersByTime(5)
  call('2', '看画布', [], { actor: 'external:claude', name: 'Claude Code' }).over()
  expect(live.list().map((a) => a.name)).toEqual(['Codex', 'Claude Code'])
})

it('says an agent is silent after two minutes without a call, and lets it go after ten', () => {
  const { live, call, told } = project()
  call('1', '移动').over()
  const at = Date.now()
  expect(live.list()[0]?.silent).toBeUndefined()
  vi.advanceTimersByTime(TELL_MS)
  const before = told()
  vi.advanceTimersByTime(SILENT_MS)
  expect(told()).toBeGreaterThan(before)
  expect(live.list()[0]?.silent).toBe(at)
  vi.advanceTimersByTime(OVER_MS)
  expect(live.list()).toEqual([])
})

it('never says an agent is silent, nor lets it go, while its picture is being made', () => {
  const { live, call, runs } = project()
  runs.push({ node: 'a', state: 'running', origin: codex })
  call('1', '开始生成').over()
  vi.advanceTimersByTime(2 * OVER_MS)
  expect(live.list()).toEqual([expect.not.objectContaining({ silent: expect.anything() })])
})

it('tells the pages at most once in a tenth of a second, and always the last', () => {
  const { call, told } = project()
  const { record } = call('1', '移动')
  for (let i = 0; i < 50; i += 1) record.tell()
  expect(told()).toBe(1)
  vi.advanceTimersByTime(TELL_MS)
  expect(told()).toBe(2)
})

it('calls off only the runs of the agent stopped, and refuses its calls until a person lets it go on', () => {
  const { live, session, call, runs, cancelled } = project()
  runs.push({ node: 'a', state: 'running', origin: codex }, { node: 'b', state: 'queued', origin: { actor: 'user' } })
  const signal = live.signal(codex, session)
  call('1', '开始生成')
  void live.stop('external:codex', person)
  expect(cancelled).toEqual(['a'])
  expect(signal.aborted).toBe(true)
  expect(live.refuses(codex, 'move')).toBe(true)
  vi.advanceTimersByTime(2 * OVER_MS)
  expect(live.refuses(codex, 'move')).toBe(true)
  live.signal(codex, session)
  void live.resume('external:codex', person)
  expect(live.refuses(codex, 'move')).toBe(false)
})

it('refuses a stopped agent a new task as well, and says that it wants one', () => {
  const { live, call } = project()
  call('1', '移动').over()
  void live.stop('external:codex', person)
  expect(live.list()[0]?.stopped).not.toHaveProperty('wants')
  expect(live.refuses(codex, 'start_task')).toBe(true)
  expect(live.list()[0]?.stopped).toMatchObject({ wants: true })
})

it('lists a stopped agent in the next project too, until it has not called for ten minutes, and again once it does', () => {
  const { live, call, runs, elsewhere, session } = project()
  runs.push({ node: 'a', state: 'running', origin: codex })
  call('1', '开始生成').over()
  void live.stop('external:codex', person)
  const counts = live.list()[0]?.stopped
  expect(counts).toMatchObject({ cancelled: 1 })
  const next = elsewhere()
  expect(next).not.toBe(session)
  expect(live.list()).toMatchObject([{ name: 'Codex', stopped: counts }])
  vi.advanceTimersByTime(OVER_MS)
  expect(live.list()).toEqual([])
  live.signal(codex, next)
  expect(live.refuses(codex, 'move')).toBe(true)
  expect(live.list()).toMatchObject([{ name: 'Codex', stopped: counts }])
  void live.resume('external:codex', person)
  expect(live.refuses(codex, 'move')).toBe(false)
})

it('tells the pages when a stopped agent calls', () => {
  const { live, call, told } = project()
  call('1', '移动').over()
  void live.stop('external:codex', person)
  vi.advanceTimersByTime(2 * TELL_MS)
  const before = told()
  live.refuses(codex, 'move')
  expect(told()).toBe(before + 1)
})

it('forgets a stopped agent whose token is revoked', () => {
  const { live, call } = project()
  call('1', '移动').over()
  void live.stop('external:codex', person)
  live.gone('external:codex')
  expect(live.list()).toEqual([])
})

it('counts a run by its own request, not one a run before it left open, and as submitted once it was', () => {
  const { live, call, runs, paid } = project()
  runs.push({ node: 'a', state: 'running', origin: codex }, { node: 'b', state: 'running', origin: codex })
  paid.push({ id: 'old', node: 'a', status: 'lost' }, { id: 'r', node: 'b', status: 'sent' })
  call('1', '开始生成').over()
  void live.stop('external:codex', person)
  paid[1]!.status = 'stopped'
  expect(live.list()[0]?.stopped).toMatchObject({ cancelled: 1, submitted: 1 })
  paid.length = 0
  expect(live.list()[0]?.stopped).toMatchObject({ cancelled: 1, submitted: 1 })
})

it('calls off the downloads the agent stopped had started, no one else’s, and goes on naming it while they last', () => {
  const { live, fetch, downloads } = project()
  downloads.add('theirs')
  live.downloadAsked('theirs', true)
  fetch('mine')
  vi.advanceTimersByTime(OVER_MS)
  expect(live.list()[0]).toMatchObject({ step: { title: '正在下载模型', at: 'models' } })
  void live.stop('external:codex', person)
  expect([...downloads]).toEqual(['theirs'])
  expect(live.list()[0]?.stopped).toMatchObject({ downloads: 1 })
})

it.each<[string, (p: ReturnType<typeof project>) => void]>([
  ['a person asked for since', ({ live }) => live.downloadAsked('mine', false)],
  ['another agent asked for since', ({ fetch }) => fetch('mine', { actor: 'external:claude' }, false)],
  ['has a file of someone else’s', ({ folder }) => folder.push('theirs', 'mine')],
])('leaves a download going that %s, and does not count it', (_, since) => {
  const p = project()
  p.fetch('mine')
  since(p)
  void p.live.stop('external:codex', person)
  expect([...p.downloads]).toEqual(['mine'])
  expect(p.live.list().find((a) => a.actor === 'external:codex')?.stopped).toMatchObject({ downloads: 0 })
})

it('calls off the files of one model as one download, asked for twice by the agent itself too', () => {
  const { live, fetch, folder } = project()
  folder.push('one', 'two')
  for (const id of folder) fetch(id)
  fetch('one', codex, false)
  void live.stop('external:codex', person)
  expect(live.list()[0]?.stopped).toMatchObject({ downloads: 1 })
})

it('goes on listing an agent whose download lasts once another project is open, and calls it off there', () => {
  const { live, fetch, downloads, elsewhere } = project()
  fetch('mine')
  elsewhere()
  expect(live.list()).toMatchObject([{ name: 'Codex', step: { title: '正在下载模型' } }])
  void live.stop('external:codex', person)
  expect(downloads.size).toBe(0)
  expect(live.list()[0]?.stopped).toMatchObject({ downloads: 1 })
})

it('counts a run once that is still ending as the call that waited for it ends', () => {
  const { live, call, runs, paid, slow } = project()
  slow.ending = true
  runs.push({ node: 'a', state: 'running', origin: codex })
  paid.push({ id: 'r', node: 'a', status: 'cancelling' })
  const { over } = call('1', '等待生成')
  void live.stop('external:codex', person)
  over()
  expect(live.list()[0]?.stopped).toMatchObject({ cancelled: 0, submitted: 0, charged: 0, unsure: 1 })
})

it('no longer counts a run as submitted once its platform says that it failed, which costs nothing', () => {
  const { live, call, runs, paid } = project()
  runs.push({ node: 'a', state: 'running', origin: codex })
  paid.push({ id: 'r', node: 'a', status: 'cancelling' })
  call('1', '开始生成').over()
  void live.stop('external:codex', person)
  paid[0]!.status = 'stopped'
  expect(live.list()[0]?.stopped).toMatchObject({ cancelled: 0, submitted: 1 })
  paid[0]!.status = 'failed'
  expect(live.list()[0]?.stopped).toMatchObject({ cancelled: 1, submitted: 0 })
})

it('calls off what a call still started while it was being stopped', () => {
  const { live, call, runs, cancelled } = project()
  const { over } = call('1', '开始生成')
  void live.stop('external:codex', person)
  runs.push({ node: 'a', state: 'queued', origin: codex })
  over()
  expect(cancelled).toEqual(['a'])
  expect(live.list()[0]?.stopped).toMatchObject({ cancelled: 1 })
})

it('tells what was stopped anew as its platform answers', () => {
  const { live, call, runs, paid } = project()
  runs.push({ node: 'a', state: 'running', origin: codex })
  paid.push({ id: 'r', node: 'a', status: 'cancelling' })
  call('1', '开始生成').over()
  void live.stop('external:codex', person)
  expect(live.list()[0]?.stopped).toEqual({ cancelled: 0, submitted: 0, charged: 0, unsure: 1, downloads: 0, kept: 0 })
  paid.length = 0
  expect(live.list()[0]?.stopped).toEqual({ cancelled: 1, submitted: 0, charged: 0, unsure: 0, downloads: 0, kept: 0 })
})

it('counts a picture that came in after the stop as kept, and of the charged runs only those that got none', () => {
  const { live, call, runs, paid, made } = project()
  const origin = { ...codex, call: '1' }
  runs.push({ node: 'a', state: 'running', origin }, { node: 'b', state: 'running', origin })
  paid.push({ id: 'r', node: 'a', status: 'cancelling' }, { id: 's', node: 'b', status: 'cancelling' })
  call('1', '开始生成').over()
  void live.stop('external:codex', person)
  for (const request of paid) request.status = 'stopped'
  expect(live.list()[0]?.stopped).toMatchObject({ submitted: 2, kept: 0 })
  for (const request of paid) Object.assign(request, { status: 'completed', charged: true })
  // Two pictures of one run do not hide the charge of the other.
  made.set('1 a', 2)
  expect(live.list()[0]?.stopped).toEqual({ cancelled: 0, submitted: 0, charged: 1, unsure: 0, downloads: 0, kept: 2 })
})

it('counts nothing that is made or charged on the same card for someone else, or by the agent once it goes on', () => {
  const { live, call, runs, ledger, made, activity } = project()
  runs.push({ node: 'a', state: 'queued', origin: { ...codex, call: '1' } })
  call('1', '开始生成').over()
  void live.stop('external:codex', person)
  const charge = (actor: string, by: string) =>
    ledger.push({ at: Date.now(), actor, call: by, targets: ['a'], cost: [{ amount: 0.2, currency: 'USD' }] })
  charge('user:lin', 'press')
  void live.resume('external:codex', person)
  charge('external:codex', '2')
  made.set('2 a', 1).set('external:codex', 1)
  live.list()
  expect([...activity.values()][0]).toMatchObject({ stopped: { cancelled: 1, charged: 0, kept: 0 } })
})

it('has the entry of a stop say which task of the agent it was of, for its result to tell what was charged', async () => {
  const { live, call, activity } = project()
  call('1', '开始生成', [], { ...codex, turn: 't1' }).over()
  await live.stop('external:codex', person)
  expect([...activity.values()]).toMatchObject([{ kind: 'agent', turn: 't1' }])
})

it('has the activity say who stopped an agent and let it go on, with what the stop came to as that changes', async () => {
  const { live, call, runs, paid, activity } = project()
  runs.push({ node: 'a', state: 'running', origin: codex })
  paid.push({ id: 'r', node: 'a', status: 'cancelling' })
  call('1', '开始生成').over()
  void live.stop('external:codex', person)
  const by = { kind: 'agent', actor: 'user:lin', account: 'lin', name: '小林', outcome: 'done' }
  expect([...activity.values()]).toMatchObject([{ ...by, title: '停止「Codex」', stopped: { cancelled: 0, unsure: 1 } }])
  await live.resume('external:codex', person)
  paid.length = 0
  live.list()
  expect([...activity.values()]).toMatchObject([
    { title: '停止「Codex」', stopped: { cancelled: 1, unsure: 0 } },
    { ...by, title: '继续「Codex」' },
  ])
})

it.each([
  ['nothing sent', [], [], false, 'cancelled'],
  ['a request called off in time', ['r'], [], false, 'cancelled'],
  ['one the platform has yet to answer for', ['r'], [{ id: 'r', status: 'cancelling' }], false, 'unsure'],
  ['one nobody knows of', ['r'], [{ id: 'r', status: 'unknown' }], false, 'unsure'],
  ['one the platform never said is cancelled', ['r'], [{ id: 'r', status: 'stopped' }], false, 'submitted'],
  ['one that was charged and is gone', ['r'], [], true, 'charged'],
] as const)('counts a run with %s as one of its own kind', (_, requests, open, charged, kind) => {
  const none = { cancelled: 0, submitted: 0, charged: 0, unsure: 0, downloads: 0, kept: 5 }
  expect(
    stoppedOf(
      [{ node: 'a', made: 0, requests: new Map(requests.map((id) => [id, undefined])) }],
      open,
      () => charged,
      () => false,
      { downloads: 0, kept: 5 },
    ),
  ).toEqual({
    ...none,
    [kind]: 1,
  })
})

it('has a stop saved, and an agent that was stopped before a restart refused until it is let go on', async () => {
  const { live, call, kept } = project()
  call('1', '移动').over()
  await live.stop('external:codex', person)
  expect(kept.mock.lastCall).toEqual(['owner', 'codex', expect.any(Number)])
  const next = project()
  next.live.heardStopped(codex, kept.mock.lastCall![2])
  expect(next.live.list()).toMatchObject([{ name: 'Codex', stopped: { cancelled: 0 } }])
  expect(next.live.refuses(codex, 'move')).toBe(true)
  await next.live.resume('external:codex', person)
  expect(next.kept.mock.lastCall).toEqual(['owner', 'codex', null])
  expect(next.live.refuses(codex, 'move')).toBe(false)
})

it('keeps an agent stopped that cannot be saved as let go on, and says why', async () => {
  const { live, call, kept } = project()
  call('1', '移动').over()
  await live.stop('external:codex', person)
  kept.mockRejectedValueOnce(new Error('磁盘已满'))
  await expect(live.resume('external:codex', person)).rejects.toThrow('磁盘已满')
  expect(live.refuses(codex, 'move')).toBe(true)
  expect(live.list()[0]).toHaveProperty('stopped')
})

it('refuses the first call of an agent whose token says it is stopped, and not one sent before it was let go on', async () => {
  const { live, session } = project()
  const late = { ...codex, stoppedAt: 5 }
  live.signal(late, session)
  expect(live.refuses(late, 'move')).toBe(true)
  await live.resume('external:codex', person)
  live.signal(late, session)
  expect(live.refuses(late, 'move')).toBe(false)
})

it('ends what an agent does here when it is stopped in another project of its person', () => {
  const { live, call, runs, cancelled, session } = project()
  runs.push({ node: 'a', state: 'running', origin: codex })
  const signal = live.signal(codex, session)
  call('1', '开始生成')
  live.heardStopped(codex, 5)
  expect([signal.aborted, cancelled]).toEqual([true, ['a']])
  live.heardStopped(codex, null)
  expect(live.refuses(codex, 'move')).toBe(false)
})

it('gives an agent the colour it had, once it comes back and in every turn of the built-in one', () => {
  const { live, call } = project()
  const colours = () => Object.fromEntries(live.list().map((a) => [a.id, a.colour]))
  call('1', '移动').over()
  const turn = (id: string) => call(id, '移动', [], { actor: 'agent:a', turn: id })
  const first = turn('t1')
  const { 'external:codex': had, t1 } = colours()
  first.over()
  vi.advanceTimersByTime(OVER_MS)
  live.list()
  turn('t2')
  call('2', '移动')
  expect(colours()).toMatchObject({ 'external:codex': had, t2: t1 })
  turn('t3')
  expect(colours()['t3']).not.toBe(t1)
})

it('says how far an agent goes, as soon as that is set, and again once its time is over', () => {
  const { live, session, call, told } = project()
  const here: Record<string, ModeSet> = {}
  Object.assign(session, { modes: { of: (key: string) => here[key] } })
  call('1', '移动', ['a'], { ...codex, standing: { is: 'review' } }).over()
  const mode = () => live.list()[0]?.mode
  expect(mode()).toEqual({ is: 'review' })
  const until = Date.now() + 60_000
  live.modeSet('external:codex', { is: 'bypass', until, then: 'review' })
  expect(mode()).toEqual({ is: 'bypass', until, back: 'review' })
  vi.advanceTimersByTime(59_000)
  const before = told()
  vi.advanceTimersByTime(1000)
  expect(told()).toBeGreaterThan(before)
  expect(mode()).toEqual({ is: 'review' })
  here['external:codex'] = { is: 'auto' }
  live.modeSet('external:codex')
  expect(mode()).toEqual({ is: 'auto', here: true, global: { is: 'bypass', until, then: 'review' } })
  delete here['external:codex']
  live.modeSet('external:codex')
  expect(mode()).toEqual({ is: 'review' })
})
