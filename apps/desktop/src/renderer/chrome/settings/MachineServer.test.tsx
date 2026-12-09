import type { MachineInfo, ServerOpened } from '@picreation/kernel/shared/calls/machines'
import { expect, it, vi } from 'vitest'
import type { ServerAdded, Servers } from '../../../shared/shell'
import { api } from '../../bridge'
import { mount } from '../../fakeDom'
import { MachineServer, redeem } from './MachineServer'

// The page in the desktop app, whose preload set the shell before the page's modules read it at import. React checks
// the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
const shell = vi.hoisted(() => {
  const servers = {
    onMachine: vi.fn((_machine: string, _address?: string) => Promise.resolve<string | null>(null)),
    addSsh: vi.fn((_invite: string, _login: object) => Promise.resolve('srv')),
    choose: vi.fn((_id: string | null) => Promise.resolve()),
  }
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, picreationShell: { servers } })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  return servers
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

const LOGIN = { alias: 'm-test000000', host: 'gpu.example', port: 22, user: 'root' }

/** A machine opened to several people, reached only over SSH. */
const SERVED: MachineInfo = {
  id: 'm-test000000',
  name: '我的显卡',
  transport: { kind: 'ssh', host: 'gpu.example', port: 22, user: 'root', dataDir: '/data', server: { port: 47610, tls: { mode: 'ssh' } } },
  billed: false,
  state: { state: 'connected' },
  engines: [],
  models: 0,
  gpus: [],
}

it('signs this desktop in as the owner of a server it is not signed in to, with the owner’s invite read again', async () => {
  vi.spyOn(api, 'machineOwnerInvite').mockResolvedValue({ invite: INVITE, ssh: LOGIN })
  const shown = mount(<MachineServer m={SERVED} />)
  await shown.settle()

  await shown.click('用所有者邀请登录')

  expect(shell.addSsh).toHaveBeenCalledExactlyOnceWith(INVITE, LOGIN)
  expect(shown.text()).toContain('已登录')
})

it('opens a billed machine only once the person confirmed its billing cannot change after, saying why until then', async () => {
  const serve = vi.spyOn(api, 'machineServe').mockReturnValue(new Promise(() => undefined))
  const transport = { kind: 'ssh', host: 'gpu.example', port: 22, user: 'root', dataDir: '/data' } as const
  const shown = mount(<MachineServer m={{ ...SERVED, transport, billed: true }} />)
  await shown.settle()
  await shown.click('开放给多人使用')
  await shown.click('开放')
  expect(serve).not.toHaveBeenCalled()
  expect(shown.text()).toContain('确认计费设置后才能开放')
  await shown.click('开放后不再更改计费设置')
  await shown.click('开放')
  expect(serve).toHaveBeenCalledOnce()
})
