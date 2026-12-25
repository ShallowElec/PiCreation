// The worker here is a fake that records the calls it is asked to make: nothing in these tests reaches a machine.
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Json } from '@picreation/plugin-api'
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { ShellMessage } from '../cli'
import type { WorkerAsk } from '../gatewayLink'
import { ROLES, type Scope } from '../shared/auth'
import { WorkerAdmin } from './workerAdmin'

const OWNER = { scopes: ROLES.owner }
const MEMBER = { scopes: ROLES.member }
/** The server owner's browser extension, as the gateway names it: `sites` alone, downloading as the owner. */
const EXTENSION = { scopes: ['sites'] as Scope[], serverOwner: true as const }

let root: string
let calls: { name: string; args: Json[] }[]
let puts: string[]
let told: { message: ShellMessage; project: string }[]
let admin: WorkerAdmin

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'picreation-gateway-'))
  for (const project of ['a', 'b']) await mkdir(join(root, 'kernels', project), { recursive: true })
  calls = []
  puts = []
  told = []
  admin = new WorkerAdmin({
    root,
    call: async (name, args) => {
      calls.push({ name, args })
      return null
    },
    put: async (_, file) => void puts.push(file),
    tell: (message, project) => told.push({ message, project }),
  })
})
afterEach(() => rm(root, { recursive: true, force: true }))

const worker = (request: string, name: string, args: Json[] = []): WorkerAsk => ({ op: 'worker', request, name, args })

it('makes the call an owner’s page asks of the worker through the kernel it forwards the page’s request to', async () => {
  const { id } = admin.open('a', OWNER, false)
  await admin.answer('a', worker(id, 'setGpuRate', [{ amount: 2, currency: 'CNY' }]))
  expect(calls).toEqual([{ name: 'setGpuRate', args: [{ amount: 2, currency: 'CNY' }] }])
})

it.each<[string, () => { project: string; ask: WorkerAsk }]>([
  ['a member’s request', () => ({ project: 'a', ask: worker(admin.open('a', MEMBER, false).id, 'setGpuRate', [null]) })],
  [
    'a member’s request to restart an engine',
    () => ({ project: 'a', ask: worker(admin.open('a', MEMBER, false).id, 'jobsRestartEngine') }),
  ],
  [
    'a request of an agent of the owner’s, which is no page of theirs',
    () => ({ project: 'a', ask: worker(admin.open('a', { ...OWNER, agent: {} }, false).id, 'setGpuRate', [null]) }),
  ],
  ['a request never forwarded', () => ({ project: 'a', ask: worker('made-up', 'setGpuRate', [null]) })],
  [
    'an owner’s request already answered',
    () => {
      const request = admin.open('a', OWNER, false)
      request.close()
      return { project: 'a', ask: worker(request.id, 'setGpuRate', [null]) }
    },
  ],
  [
    'an owner’s request to another project’s kernel',
    () => ({ project: 'b', ask: worker(admin.open('a', OWNER, false).id, 'setGpuRate', [null]) }),
  ],
  ...['clientAdd', 'clientAccounts', 'cancelAccount', 'queueClose', 'idleShutdown'].map(
    (name): [string, () => { project: string; ask: WorkerAsk }] => [
      `${name} in an owner’s request`,
      () => ({ project: 'a', ask: worker(admin.open('a', OWNER, false).id, name) }),
    ],
  ),
  [
    'installPlugin in the owner’s extension’s request',
    () => ({ project: 'a', ask: worker(admin.open('a', EXTENSION, false).id, 'installPlugin') }),
  ],
  [
    'downloadsStart for another account in the owner’s extension’s request',
    () => ({
      project: 'a',
      ask: worker(admin.open('a', EXTENSION, false).id, 'downloadsStart', [{ file: 'f' }, { id: 'm', name: '成员' }]),
    }),
  ],
])('refuses a kernel a call on the worker cited in %s, which the worker never hears', async (_, made) => {
  const { project, ask } = made()
  await expect(admin.answer(project, ask)).rejects.toMatchObject({ code: 'forbidden' })
  expect(calls).toEqual([])
})

it('lets the owner’s extension’s request start a download on the worker, as the owner’s', async () => {
  const { id } = admin.open('a', EXTENSION, false)
  await admin.answer('a', worker(id, 'downloadsStart', [{ file: 'f' }]))
  expect(calls).toEqual([{ name: 'downloadsStart', args: [{ file: 'f' }] }])
})

it.each([
  ['outside it', async () => writeFile(join(root, 'vault.key'), 'secret').then(() => join(root, 'vault.key'))],
  [
    'linked from inside it',
    async () => {
      await writeFile(join(root, 'vault.key'), 'secret')
      await symlink(join(root, 'vault.key'), join(root, 'kernels', 'a', 'plugin-linked'))
      return join(root, 'kernels', 'a', 'plugin-linked')
    },
  ],
])('sends the worker’s store no file but the asking kernel’s own: refuses one %s', async (_, made) => {
  const file = await made()
  const { id } = admin.open('a', OWNER, false)
  await expect(admin.answer('a', { op: 'workerPut', request: id, file, sha256: '0'.repeat(64), size: 6 })).rejects.toMatchObject({
    code: 'forbidden',
  })
  expect(puts).toEqual([])
})

it('sends the worker’s store a plugin archive staged in the asking kernel’s folder for an owner’s request', async () => {
  const file = join(root, 'kernels', 'a', 'plugin-1')
  await writeFile(file, 'archive')
  const { id } = admin.open('a', OWNER, false)
  await admin.answer('a', { op: 'workerPut', request: id, file, sha256: '0'.repeat(64), size: 7 })
  expect(puts).toHaveLength(1)
})

it('tells a kernel the worker’s channels only while an owner’s event stream it follows for is open', async () => {
  const stream = admin.open('a', OWNER, true)
  admin.heard('gpu', '{}')
  await admin.answer('a', { op: 'workerFollow', request: stream.id })
  admin.heard('gpu', '{"name":"RTX 4090"}')
  admin.heard('idle', '{}')
  admin.started()
  stream.close()
  admin.heard('gpu', '{}')
  expect(told).toEqual([
    { message: { type: 'worker-event', channel: 'gpu', data: '{"name":"RTX 4090"}' }, project: 'a' },
    { message: { type: 'worker-started' }, project: 'a' },
  ])
})

it.each([
  ['a member’s event stream', () => admin.open('a', MEMBER, true).id],
  ['an owner’s call that is no event stream', () => admin.open('a', OWNER, false).id],
])('follows the worker for no kernel citing %s', async (_, made) => {
  await expect(admin.answer('a', { op: 'workerFollow', request: made() })).rejects.toMatchObject({ code: 'forbidden' })
  admin.heard('gpu', '{}')
  expect(told).toEqual([])
})
