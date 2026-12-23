import type { Session } from '@picreation/kernel/shared/api'
import type { Principal } from '@picreation/kernel/shared/auth'
import { beforeEach, expect, it, vi } from 'vitest'
import { api } from '../../bridge'
import { mount } from '../../fakeDom'
import { Store } from '../../store'
import { toast } from '../../toast'
import { Remote } from './Remote'

// The desktop app's window on its own kernel, whose shell asks natively before pairing and picks the TLS files.
const shell = vi.hoisted(() => {
  const state = { enabled: true, host: '0.0.0.0', port: 47620, tls: null, urls: ['http://192.168.1.5:47620/'], networks: {} }
  const security = {
    remote: vi.fn(() => Promise.resolve(state)),
    setRemote: vi.fn(() => Promise.resolve(state)),
    pair: vi.fn(),
  }
  const pickPath = vi.fn()
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, picreationShell: { kernel: 'local', security, pickPath } })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  return { security, pickPath }
})

vi.mock(import('../../toast'), async (original) => ({ ...(await original()), toast: vi.fn() }))

beforeEach(() => {
  vi.spyOn(api, 'devices').mockResolvedValue([])
  shell.security.pair.mockReset()
  shell.security.setRemote.mockClear()
})

it('lists a device that could not be revoked as it is from then on, and says why it was not', async () => {
  const phone: Principal = { id: 'd1', name: '手机', kind: 'device', scopes: ['view'], createdAt: 1, expiresAt: null }
  vi.mocked(api.devices)
    .mockResolvedValueOnce([phone])
    .mockResolvedValueOnce([{ ...phone, expiresAt: 0 }])
  vi.spyOn(console, 'error').mockReturnValue()
  vi.spyOn(api, 'revokeDevice').mockRejectedValue(new Error('磁盘已满'))
  const page = mount(<Remote store={new Store({ runs: [], preferences: {} } as unknown as Session, { state: 'idle' })} />)
  await page.settle()
  await page.click('撤销')
  await page.click('确认撤销')
  expect([vi.mocked(toast).mock.lastCall, page.text()]).toEqual([['磁盘已满'], expect.stringContaining('已过期')])
})

it('makes a new pairing code with one press of 重新生成', async () => {
  const expiresAt = Date.now() + 300_000
  shell.security.pair
    .mockResolvedValueOnce({ code: '111222', expiresAt, urls: [] })
    .mockResolvedValueOnce({ code: '333444', expiresAt, urls: [] })
  const page = mount(<Remote store={new Store({ runs: [], preferences: {} } as unknown as Session, { state: 'idle' })} />)
  await page.settle()
  await page.click('生成配对码')
  await page.click('重新生成')
  expect([shell.security.pair.mock.calls.length, page.text()]).toEqual([2, expect.stringContaining('333 444')])
})

it('makes the next pairing code with a role changed after a code was shown', async () => {
  const expiresAt = Date.now() + 300_000
  shell.security.pair.mockResolvedValue({ code: '111222', expiresAt, urls: [] })
  const page = mount(<Remote store={new Store({ runs: [], preferences: {} } as unknown as Session, { state: 'idle' })} />)
  await page.settle()
  await page.click('生成配对码')
  await page.click('仅查看')
  await page.click('生成配对码')
  expect(shell.security.pair.mock.calls.map(([options]) => options.role)).toEqual(['editor', 'viewer'])
})

it('says the certificate is unchanged when the key’s dialog is cancelled', async () => {
  shell.pickPath.mockResolvedValueOnce('/certs/cert.pem').mockResolvedValueOnce(null)
  const page = mount(<Remote store={new Store({ runs: [], preferences: {} } as unknown as Session, { state: 'idle' })} />)
  await page.settle()
  await page.click('选择…')
  expect([vi.mocked(toast).mock.calls, shell.security.setRemote.mock.calls]).toEqual([[['没有选择私钥，证书未更改']], []])
})
