import { afterEach, expect, it, vi } from 'vitest'
import type { ShellMessage } from './cli'
import type { WorkerLink } from './gatewayLink'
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

it('reads the worker’s channels once more a moment later when no owner’s stream could read them as it started again', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const listeners = new Set<(message: ShellMessage) => void>()
  let answer: () => unknown = () => stateSaying('before')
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
  try {
    const envs: unknown[] = []
    admin.on('envs', (payload) => envs.push(payload), OWNER_PAGE, 'stream')
    await vi.waitFor(() => expect(envs).toEqual(['before']))
    // The worker just started does not answer yet.
    answer = () => {
      throw new Error('restarting')
    }
    for (const listener of listeners) listener({ type: 'worker-started' })
    await vi.advanceTimersByTimeAsync(0)
    answer = () => stateSaying('after')
    await vi.advanceTimersByTimeAsync(1000)

    expect(envs).toEqual(['before', 'after'])
  } finally {
    admin.stop()
  }
})

it('asks the worker nothing more once stopped while its channels were being read again', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const listeners = new Set<(message: ShellMessage) => void>()
  const reads: PromiseWithResolvers<unknown>[] = []
  const link: WorkerLink = {
    ask: (async (op: string) => {
      if (op !== 'worker') return null
      const read = Promise.withResolvers<unknown>()
      reads.push(read)
      return read.promise
    }) as WorkerLink['ask'],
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
  const envs: unknown[] = []
  admin.on('envs', (payload) => envs.push(payload), OWNER_PAGE, 'stream')
  await vi.waitFor(() => expect(reads).toHaveLength(1))
  reads[0]!.resolve(stateSaying('before'))
  await vi.waitFor(() => expect(envs).toEqual(['before']))
  for (const listener of listeners) listener({ type: 'worker-started' })
  await vi.waitFor(() => expect(reads).toHaveLength(2))
  admin.stop()
  reads[1]!.reject(new Error('the kernel is closing'))
  await vi.advanceTimersByTimeAsync(1000)

  expect(reads).toHaveLength(2)
  expect(vi.getTimerCount()).toBe(0)
})

/** The worker's state, with `what` on each channel it relays. */
const stateSaying = (what: string) => Object.fromEntries(RELAYED.map((channel) => [channel, what])) as unknown as WorkerState
