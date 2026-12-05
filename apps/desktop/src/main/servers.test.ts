import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Servers } from './servers'

// A server's session refuses its certificate as the network service does once a refusal is kept: without asking again;
// a test that needs the server to answer serves `served` instead.
const net = vi.hoisted(() => ({ served: undefined as Record<string, string> | undefined }))
vi.mock('electron', () => ({
  session: {
    fromPartition: () => ({
      clearStorageData: () => Promise.resolve(),
      setCertificateVerifyProc: () => undefined,
      setPermissionRequestHandler: () => undefined,
      webRequest: { onBeforeSendHeaders: () => undefined },
      fetch: (url: string) => {
        const body = net.served?.[new URL(url).pathname]
        return body === undefined ? Promise.reject(new Error('net::ERR_CERT_AUTHORITY_INVALID')) : Promise.resolve(new Response(body))
      },
    }),
  },
}))

const OLD = '35F9-C4DE-7819-F3D9-C589-B154-38C0-4921'
const NEW = 'A1B2-0000-1111-2222-3333-4444-5555-6666'
const keychain = { seal: (text: string) => Promise.resolve(text), open: (sealed: string) => Promise.resolve(sealed) }

const folders: string[] = []
afterEach(async () => {
  net.served = undefined
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true })
})

/** Servers kept in a new folder, with one signed in to and pinned to `OLD`. */
async function oneServer() {
  const folder = await mkdtemp(join(tmpdir(), 'servers-'))
  folders.push(folder)
  const servers = new Servers(join(folder, 'servers.json'), keychain, folder, () => Promise.resolve())
  const account = { id: 'a1', name: '小林', role: 'member' as const }
  const { id } = await servers.list.add(
    { url: 'https://gpu.example.com', name: 'GPU', spki: OLD, account },
    `pd_00112233aabbccdd_${'x'.repeat(43)}`,
  )
  return { servers, id }
}

it.each([
  ['a changed certificate, until it is trusted', { kind: 'certificate', pinned: OLD, presented: NEW } as const, 'certificate', 'changed'],
  [
    'not a server that could not be reached',
    { kind: 'unreachable', message: 'net::ERR_CONNECTION_REFUSED' } as const,
    undefined,
    'offline',
  ],
  [
    'not a server on another protocol, which may have been updated since',
    { kind: 'protocol', message: '服务器版本较旧，请让所有者更新服务器' } as const,
    undefined,
    'offline',
  ],
])('keeps through 断开 and 连接 again %s', async (_, problem, kept, status) => {
  const { servers, id } = await oneServer()
  servers.problems.set(id, problem)

  await servers.choose(null)
  await servers.choose(id)

  expect(servers.list.view(servers.problems).servers[0]?.problem?.kind).toBe(kept)
  expect(await servers.status(id)).toBe(status)
})

it.each([
  ['nothing typed', '', false],
  ['the old fingerprint’s first group', '35F9', false],
  ['the new one’s first group', 'a1b2', true],
])('trusts a changed certificate only once its first group is typed: %s', async (_, typed, trusted) => {
  const { servers, id } = await oneServer()
  servers.problems.set(id, { kind: 'certificate', pinned: OLD, presented: NEW })

  const answer = await servers.trust(id, typed).then(
    () => 'trusted',
    (error: unknown) => String(error),
  )
  expect(answer).toBe(trusted ? 'trusted' : 'Error: 输入的不是新证书指纹的第一组')
  expect(servers.list.get(id)?.spki).toBe(trusted ? NEW : OLD)
})

it('drags out each picture’s own bytes when two pictures share a name', async () => {
  const { servers, id } = await oneServer()
  const entry = servers.list.get(id)!
  const first = `/p/0123456789abcdef/assets/${'a'.repeat(64)}.png`
  const second = `/p/0123456789abcdef/assets/${'b'.repeat(64)}.png`
  net.served = { [first]: 'first picture', [second]: 'second picture' }

  await servers.prefetch(entry, first, '灯塔')
  await servers.prefetch(entry, second, '灯塔')

  expect(await readFile(servers.fetched(first), 'utf8')).toBe('first picture')
  expect(servers.fetched(first).endsWith('灯塔.png')).toBe(true)
})
