import type { ServerOpened } from '@picreation/kernel/shared/calls/machines'
import { expect, it, vi } from 'vitest'
import type { ServerAdded, Servers } from '../../../shared/shell'
import { redeem } from './MachineServer'

// The page's modules read the window and location at import.
vi.hoisted(() => {
  vi.stubGlobal('window', {})
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
})

const INVITE = 'PiCreation 服务器所有者的邀请：\n  链接    https://gpu.example:47610/i/aaaa\n  验证码  123456'

/** Servers that answer adding with `added`, and what each sign-in was asked with. */
function manage(added: ServerAdded = { state: 'added', id: 'srv' }) {
  const calls: unknown[][] = []
  const servers = {
    add: async (...args: unknown[]) => {
      calls.push(['add', ...args])
      return added
    },
    addSsh: async (...args: unknown[]) => {
      calls.push(['addSsh', ...args])
      return 'srv'
    },
  } as unknown as Servers
  return { servers, calls }
}

it.each<[string, ServerOpened, unknown[]]>([
  [
    'through the machine’s SSH login',
    { invite: INVITE, ssh: { alias: 'm-test000000', host: 'gpu.example', port: 22, user: 'root' } },
    ['addSsh', INVITE, { alias: 'm-test000000', host: 'gpu.example', port: 22, user: 'root' }],
  ],
  ['at the address people reach', { invite: INVITE, address: 'https://gpu.example:47610' }, ['add', INVITE]],
])('signs in as the owner once, %s', async (_, opened, call) => {
  const { servers, calls } = manage()

  expect(await redeem(servers, opened)).toBe('srv')
  expect(calls).toEqual([call])
})

it('signs nothing in when the certificate is not the invite’s', async () => {
  const { servers, calls } = manage({ state: 'mismatch', expected: 'AAAA', presented: 'BBBB' })

  await expect(redeem(servers, { invite: INVITE, address: 'https://gpu.example:47610' })).rejects.toThrow('不一致')
  expect(calls).toHaveLength(1)
})
