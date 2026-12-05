import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Servers } from './servers'

vi.mock('electron', () => ({ session: { fromPartition: () => ({ clearStorageData: () => Promise.resolve() }) } }))

const OLD = '35F9-C4DE-7819-F3D9-C589-B154-38C0-4921'
const NEW = 'A1B2-0000-1111-2222-3333-4444-5555-6666'
const keychain = { seal: (text: string) => Promise.resolve(text), open: (sealed: string) => Promise.resolve(sealed) }

const folders: string[] = []
afterEach(async () => {
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true })
})

it.each([
  ['nothing typed', '', false],
  ['the old fingerprint’s first group', '35F9', false],
  ['the new one’s first group', 'a1b2', true],
])('trusts a changed certificate only once its first group is typed: %s', async (_, typed, trusted) => {
  const folder = await mkdtemp(join(tmpdir(), 'servers-'))
  folders.push(folder)
  const servers = new Servers(join(folder, 'servers.json'), keychain, folder)
  const account = { id: 'a1', name: '小林', role: 'member' as const }
  const { id } = await servers.list.add(
    { url: 'https://gpu.example.com', name: 'GPU', spki: OLD, account },
    `pd_00112233aabbccdd_${'x'.repeat(43)}`,
  )
  servers.problems.set(id, { kind: 'certificate', pinned: OLD, presented: NEW })

  const answer = await servers.trust(id, typed).then(
    () => 'trusted',
    (error: unknown) => String(error),
  )
  expect(answer).toBe(trusted ? 'trusted' : 'Error: 输入的不是新证书指纹的第一组')
  expect(servers.list.get(id)?.spki).toBe(trusted ? NEW : OLD)
})
