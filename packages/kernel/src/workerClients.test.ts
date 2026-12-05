import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { lockWorker } from './worker'
import { WorkerClients, workerClientCommand } from './workerClients'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-clients-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

/** Runs `picreation-kernel worker-client …` on the test's folder; answers what it printed. */
async function command(...argv: string[]): Promise<string[]> {
  const printed: string[] = []
  await workerClientCommand([...argv, '--data', dir], (line) => printed.push(line))
  return printed
}

it.each<[string, string, string[]]>([
  ['a kernel client, which may only see the worker and run on it', 'kernel', ['view', 'run']],
  ['an admin client, which may do anything', 'admin', ['view', 'edit', 'run', 'own', 'admin']],
])('lets in a token made at the command line as %s, keeping only its hash', async (_, kind, scopes) => {
  const [token = ''] = await command('add', '--kind', kind, '--name', '服务器')
  const principal = new WorkerClients(dir).verify(token)
  expect(principal).toMatchObject({ name: '服务器', scopes })
  // The secret is base64url, so it may itself contain `_`: take everything after the id.
  const secret = /^pcw_[0-9a-f]+_(.+)$/.exec(token)?.[1]
  expect(secret).toBeTruthy()
  expect(await readFile(join(dir, 'clients.json'), 'utf8')).not.toContain(secret)
  expect((await stat(join(dir, 'clients.json'))).mode & 0o777).toBe(0o600)
})

it('refuses a token revoked at the command line at once, and one changed by a character', async () => {
  const running = new WorkerClients(dir)
  const [token = ''] = await command('add', '--kind', 'kernel', '--name', '项目')
  const id = running.verify(token)?.id ?? ''
  expect(running.verify(`${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`)).toBeNull()
  await command('revoke', id)
  expect(running.verify(token)).toBeNull()
})

it('lists the accounts set for a kernel client, which the worker running then reads', async () => {
  const running = new WorkerClients(dir)
  const [token = ''] = await command('add', '--kind', 'kernel', '--name', '项目')
  const id = running.verify(token)?.id ?? ''
  await command('accounts', id, 'alice', 'bob')
  expect(running.accountsOf(id)).toEqual(['alice', 'bob'])
  expect(await command('list')).toEqual([`${id}\tkernel\t项目\talice\tbob`])
})

it('refuses a change while a worker runs on the folder, as its gateway manages the clients then', async () => {
  const unlock = await lockWorker(dir)
  try {
    await expect(command('add', '--kind', 'kernel', '--name', '项目')).rejects.toThrow('worker 正在运行，请在应用里管理客户端')
    expect(new WorkerClients(dir).list()).toEqual([])
  } finally {
    await unlock()
  }
})
