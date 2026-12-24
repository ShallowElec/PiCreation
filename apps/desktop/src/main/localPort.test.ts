import { mkdtemp, rm } from 'node:fs/promises'
import { once } from 'node:events'
import { createServer, Server, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as after } from 'node:timers/promises'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { LOCAL_PORT } from '../shared/shell'
import { portFree, readLocalPort, saveLocalPort } from './localPort'

vi.mock('node:timers/promises', () => ({ setTimeout: vi.fn() }))

let dir = ''
let file = ''

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-port-'))
  file = join(dir, 'local-port.json')
})
afterEach(() => rm(dir, { recursive: true, force: true }))

it('starts the kernel on the fixed port until the user keeps another', async () => {
  expect(await readLocalPort(file)).toBe(LOCAL_PORT)
  await saveLocalPort(file, 50123)
  expect(await readLocalPort(file)).toBe(50123)
})

it.each([80, 65536, 47620.5, '47621', null])('refuses to keep %j and keeps the port it had', async (port) => {
  await saveLocalPort(file, 50123)
  await expect(saveLocalPort(file, port)).rejects.toThrow('端口需为 1024 到 65535 之间的整数')
  expect(await readLocalPort(file)).toBe(50123)
})

it.each([
  ['is there again once the other program let go of it', 3, false, 3],
  ['is given up after five seconds', Infinity, false, 20],
  ['is given up as the app quits', Infinity, true, 0],
])('the kernel’s port, taken while it restarted, %s', async (_, lets, quitting, looks) => {
  const other = createServer().listen(0, '127.0.0.1')
  await once(other, 'listening')
  const { port } = other.address() as AddressInfo
  const waits = vi.mocked(after).mockReset()
  waits.mockImplementation(async () => {
    if (waits.mock.calls.length === lets) await new Promise((resolve) => other.close(resolve))
  })
  await portFree(port, () => quitting)
  other.close()
  expect(waits.mock.calls.map(([ms]) => ms)).toEqual(new Array(looks).fill(250))
})

it('a port Windows keeps for another program is waited for as a taken one', async () => {
  const waits = vi.mocked(after).mockReset()
  // Has the next port asked for refused as Windows refuses one it keeps.
  vi.spyOn(Server.prototype, 'listen').mockImplementationOnce(function (this: Server) {
    process.nextTick(() => this.emit('error', Object.assign(new Error('listen EACCES'), { code: 'EACCES' })))
    return this
  })
  await portFree(0, () => false)
  expect(waits).toHaveBeenCalledOnce()
})
