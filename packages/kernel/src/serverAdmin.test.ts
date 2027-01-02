import { afterEach, expect, it, vi } from 'vitest'
import type { ShellMessage } from './cli'
import type { WorkerLink } from './gatewayLink'
import type { Session } from './shared/api'
import { queryModels } from './modelQuery'
import { modelQuerySchema, type LibraryModel, type ModelSearch } from './shared/models'
import { ServerAdmin } from './serverAdmin'
import { ROLES, type Principal } from './shared/auth'
import { RELAYED, type WorkerState } from './shared/calls/worker'

const OWNER_PAGE: Principal = { id: 'o', name: '主', kind: 'person', scopes: [...ROLES.owner], account: 'o', createdAt: 0, expiresAt: null }

afterEach(() => {
  vi.useRealTimers()
})

it.each<[string, unknown[], unknown[] | null]>([
  ['setEngineUpdate', ['engine@server', 'notify'], ['engine', 'notify']],
  ['setEngineUpdate', ['cloud', 'notify'], null],
  ['libraryCall', ['download', ['model:a'], 'engine@server'], ['download', ['model:a'], 'engine']],
  ['libraryCall', ['refresh', [], 'cloud'], null],
  ['credentialHint', ['local', 'key'], ['local', 'key']],
  ['credentialHint', ['personal', 'key'], null],
  ['queryModels', [{ id: 'cloud:shared' }], null],
  ['queryModels', [{ id: 'cloud:platform:own' }], null],
  ['queryModels', [{ id: 'sha256:abc', facets: { runsOn: ['local@server'] } }], [{ id: 'sha256:abc', facets: { runsOn: ['local'] } }]],
  ['queryModels', [{ text: 'cloud:shared' }], [{ text: 'cloud:shared' }]],
  ['favouriteModels', [['cloud:shared'], true], null],
  ['favouriteModels', [['sha256:abc'], true], [['sha256:abc'], true]],
  ['folderRoots', ['machine'], ['machine']],
  ['folderRoots', [], null],
  ['runOn', ['model', 'engine@server'], null],
  ['checkKey', ['cloud'], null],
])('forwards only the machine part of the owner’s %s request %j', (name, args, expected) => {
  const admin = new ServerAdmin({
    link: { on: () => () => {}, ask: () => expect.fail('routing must not send the call') },
    staging: '',
    machineCredentials: (plugin) => plugin === 'local',
    workerBackends: () => new Set(),
    ask: () => expect.fail('no prompt needed'),
    log: () => undefined,
  })
  try {
    expect(admin.forwarded(name, args, { principal: OWNER_PAGE })).toEqual(expected && { name, args: expected })
    const member = { ...OWNER_PAGE, scopes: [...ROLES.member] }
    expect(admin.forwarded(name, args, { principal: member })).toBeNull()
  } finally {
    admin.stop()
  }
})

it('shows the owner’s personal cloud stars alongside the worker’s file stars in one sorted, paged result', async () => {
  const file = (name: string): LibraryModel => ({
    id: `sha256:${name}`,
    name,
    source: 'imported',
    kind: 'model',
    state: 'ready',
    locations: [],
    machines: [],
    size: 1,
    runsOn: ['cpu'],
    capabilities: ['text-to-image'],
    favourite: true,
  })
  const machine = ['A', 'C', 'D', 'E', 'F'].map(file)
  const cloud: LibraryModel = { ...file('B'), id: 'cloud:b', source: 'cloud', runsOn: ['cloud'], favourite: false }
  const page = (models: LibraryModel[], q: ModelSearch) => queryModels(models, q, [], { backends: [] }, [])
  const reads: ModelSearch[] = []
  const writes: unknown[][] = []
  const admin = new ServerAdmin({
    link: {
      on: () => () => {},
      ask: (async (_op: string, { name, args }: { name: string; args: unknown[] }) => {
        if (name === 'favouriteModels') {
          writes.push(args)
          return null
        }
        const q = modelQuerySchema.parse(args[0])
        reads.push(q)
        return page(machine, q)
      }) as WorkerLink['ask'],
    },
    staging: '',
    machineCredentials: () => false,
    workerBackends: () => new Set(['cpu']),
    ask: () => expect.fail('no prompt needed'),
    log: () => undefined,
  })
  const ctx = { principal: OWNER_PAGE, request: 'page' }
  const read = (query: Partial<ModelSearch>) => admin.models([query], (q) => page([cloud], q), ctx)
  try {
    await admin.favourite(
      [[cloud.id, machine[0]!.id], true],
      (ids, on) => {
        expect(ids).toEqual([cloud.id])
        cloud.favourite = on
      },
      ctx,
    )
    expect(writes).toEqual([[[machine[0]!.id], true]])
    const stars = { favourite: ['yes'] }
    const first = await read({ facets: stars, limit: 2 })
    expect(first).toMatchObject({
      models: [{ name: 'A', runsOn: ['cpu@server'] }, { id: cloud.id }],
      total: 6,
      facets: { favourite: { yes: 6 }, source: { imported: 5, cloud: 1 } },
    })
    expect((await read({ facets: stars, offset: 4, limit: 1 })).models.map((m) => m.name)).toEqual(['E'])
    expect(reads.map(({ offset, limit }) => [offset, limit])).toEqual([
      [0, 2],
      [3, 2],
    ])
    expect((await read({ facets: { source: ['cloud'] } })).models).toEqual([cloud])
    expect(await read({ facets: { source: ['imported'] } })).toMatchObject({ total: 5, facets: { source: { imported: 5, cloud: 1 } } })
  } finally {
    admin.stop()
  }
})

function watching(answer: () => unknown) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const listeners = new Set<(message: ShellMessage) => void>()
  const link: WorkerLink = {
    ask: (async (op: string) => (op === 'worker' ? answer() : null)) as WorkerLink['ask'],
    on: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  const admin = new ServerAdmin({
    link,
    staging: '',
    machineCredentials: () => false,
    workerBackends: () => new Set(),
    ask: () => Promise.reject(new Error('no page asks here')),
    log: () => undefined,
  })
  const send = (message: ShellMessage) => {
    for (const listener of listeners) listener(message)
  }
  return { admin, send }
}

const page = { principal: OWNER_PAGE, request: 'page' }
const update: ShellMessage = { type: 'worker-event', channel: 'envs', data: JSON.stringify('live') }

it.each(['retry', 'session'])('resumes events on the original stream after a failed first read and a successful %s', async (how) => {
  let online = false
  const { admin, send } = watching(() => {
    if (!online) throw new Error('restarting')
    return stateSaying('current')
  })
  try {
    const envs: unknown[] = []
    admin.on('envs', (payload) => envs.push(payload), OWNER_PAGE, 'stream')
    await vi.advanceTimersByTimeAsync(0)
    online = true
    if (how === 'session') await admin.session({} as Session, page)
    else await vi.advanceTimersByTimeAsync(1000)
    send(update)
    await vi.advanceTimersByTimeAsync(1000)
    expect(envs).toEqual(['current', 'live'])
  } finally {
    admin.stop()
  }
})

it.each(['another stream', 'a new connection', 'a worker restart', 'a session'])(
  'keeps the latest worker event when a snapshot overlaps %s',
  async (overlap) => {
    const old = Promise.withResolvers<WorkerState>()
    let first = true
    const { admin, send } = watching(() => {
      if (!first) return stateSaying('current')
      first = false
      return old.promise
    })
    try {
      const envs: unknown[] = []
      const listen = (payload: unknown) => envs.push(payload)
      const session = overlap === 'a session' ? admin.session({} as Session, page) : undefined
      const release = admin.on('envs', listen, OWNER_PAGE, 'first')
      await vi.advanceTimersByTimeAsync(0)
      if (overlap === 'a worker restart') send({ type: 'worker-started' })
      if (overlap === 'a new connection') release?.()
      if (overlap === 'another stream' || overlap === 'a new connection') admin.on('envs', listen, OWNER_PAGE, 'second')
      await vi.advanceTimersByTimeAsync(0)
      send(update)
      old.resolve(stateSaying('old'))
      await session
      await vi.advanceTimersByTimeAsync(0)
      expect(envs).toEqual(['current', 'live'])
      expect((await admin.session({} as Session, page)).envs).toBe('live')
    } finally {
      admin.stop()
    }
  },
)

it('reads the worker’s channels once more a moment later when no owner’s stream could read them as it started again', async () => {
  let answer: () => unknown = () => stateSaying('before')
  const { admin, send } = watching(() => answer())
  try {
    const envs: unknown[] = []
    admin.on('envs', (payload) => envs.push(payload), OWNER_PAGE, 'stream')
    await vi.waitFor(() => expect(envs).toEqual(['before']))
    // The worker just started does not answer yet.
    answer = () => {
      throw new Error('restarting')
    }
    send({ type: 'worker-started' })
    await vi.advanceTimersByTimeAsync(0)
    answer = () => stateSaying('after')
    await vi.advanceTimersByTimeAsync(1000)

    expect(envs).toEqual(['before', 'after'])
  } finally {
    admin.stop()
  }
})

it('asks the worker nothing more once stopped while its channels were being read again', async () => {
  const reads: PromiseWithResolvers<unknown>[] = []
  const { admin, send } = watching(() => {
    const read = Promise.withResolvers<unknown>()
    reads.push(read)
    return read.promise
  })
  const envs: unknown[] = []
  admin.on('envs', (payload) => envs.push(payload), OWNER_PAGE, 'stream')
  await vi.waitFor(() => expect(reads).toHaveLength(1))
  reads[0]!.resolve(stateSaying('before'))
  await vi.waitFor(() => expect(envs).toEqual(['before']))
  send({ type: 'worker-started' })
  await vi.waitFor(() => expect(reads).toHaveLength(2))
  admin.stop()
  reads[1]!.reject(new Error('the kernel is closing'))
  await vi.advanceTimersByTimeAsync(1000)

  expect(reads).toHaveLength(2)
  expect(vi.getTimerCount()).toBe(0)
})

/** The worker's state, with `what` on each channel it relays. */
const stateSaying = (what: string) => Object.fromEntries(RELAYED.map((channel) => [channel, what])) as unknown as WorkerState
