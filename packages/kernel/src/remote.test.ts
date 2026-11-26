import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { serve } from './http'
import { createKernel } from './kernel'
import { Remote } from './remote'
import type { RemoteState } from './shared/admin'

let dir = ''

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-remote-'))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

/** A port nothing listens on. */
const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo
      probe.close(() => resolve(port))
    })
  })

const token = 'launch'
const startKernel = () =>
  createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    version: '1.0.0',
    token,
    listen: (served, host, port) => serve(served, { host, port }),
  })

it('opens and closes the network listener on remote.set, closing its event streams', async () => {
  const kernel = await startKernel()
  try {
    const port = await freePort()
    const at = `http://127.0.0.1:${port}`
    const on = (await kernel.admin('remote.set', [{ enabled: true, host: '127.0.0.1', port }])) as RemoteState
    expect(on.urls).toEqual([`${at}/`])
    const stream = await fetch(`${at}/events`, { headers: { authorization: `Bearer ${token}` } })
    const reader = stream.body!.getReader()
    await reader.read()

    await kernel.admin('remote.set', [{ enabled: false }])
    // The stream ends whether the connection is closed cleanly or dropped.
    for (;;) if ((await reader.read().catch(() => ({ done: true }))).done) break
    await expect(fetch(`${at}/hello`)).rejects.toThrow()
    expect(JSON.parse(await readFile(join(dir, 'data', 'remote.json'), 'utf8'))).toMatchObject({ enabled: false, port })
  } finally {
    await kernel.close()
  }
})

it('refuses a port it cannot listen on and keeps serving the old one', async () => {
  const kernel = await startKernel()
  const taken = createServer()
  try {
    const port = await freePort()
    await kernel.admin('remote.set', [{ enabled: true, host: '127.0.0.1', port }])
    await new Promise<void>((resolve) => taken.listen(0, '127.0.0.1', resolve))
    const busy = (taken.address() as AddressInfo).port
    await expect(kernel.admin('remote.set', [{ port: busy }])).rejects.toMatchObject({ code: 'refused' })
    expect((await fetch(`http://127.0.0.1:${port}/hello`)).status).toBe(200)
    expect(await kernel.admin('remote.get', [])).toMatchObject({ enabled: true, port })
  } finally {
    taken.close()
    await kernel.close()
  }
})

it.each([
  ['not JSON', '{'],
  ['an unknown field', JSON.stringify({ enabled: true, host: '0.0.0.0', port: 47600, tls: null, open: true })],
  ['a port out of range', JSON.stringify({ enabled: true, host: '0.0.0.0', port: 70000, tls: null })],
])('refuses a remote.json that fails its schema, %s, and serves no network', async (_, text) => {
  const file = join(dir, 'remote.json')
  await writeFile(file, text)
  const listen = vi.fn()
  const remote = new Remote(file, listen)
  await expect(remote.start()).rejects.toThrow(file)
  expect([listen.mock.calls, remote.get()]).toEqual([[], expect.objectContaining({ enabled: false, urls: [] })])
})
