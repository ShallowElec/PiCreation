import type { Session } from '@picreation/kernel/shared/api'
import { inFull } from '../../../shared/failure'
import type { ServersState } from '../../../shared/shell'
import { expect, it, vi } from 'vitest'

// The desktop app's window on its own kernel, which manages the servers; the page's modules read its shell and location
// at import. React checks the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  const list = (): Promise<ServersState> => Promise.resolve({ current: null, servers: [] })
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, picreationShell: { kernel: 'local', servers: { list } } })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const { api } = await import('../../bridge')
const { mount } = await import('../../fakeDom')
const { servers } = await import('../../shell')
const { Store } = await import('../../store')
const { ServersPlace } = await import('./Servers')

const store = new Store({ runs: [], principal: { scopes: [] } } as unknown as Session, { state: 'idle' })

it('通过 SSH reads the host keys only of a command the kernel can read, and says why it cannot', async () => {
  vi.spyOn(api, 'machineParse').mockImplementation((command) =>
    command === 'ssh root@'
      ? Promise.reject(new Error('缺少用户名，应该像 root@主机'))
      : Promise.resolve({ host: 'gpu.example.com', port: 22, user: 'root' }),
  )
  const shown = mount(<ServersPlace store={store} />)
  await shown.settle()
  await shown.click('通过 SSH')
  const reading = () => shown.tagged('button').find((b) => b.class === 'pill primary')
  await shown.type('ssh -p 22 root@主机', 'ssh root@')
  expect(shown.text()).toContain('缺少用户名，应该像 root@主机')
  expect(reading()).toMatchObject({ 'aria-disabled': 'true', 'data-tip': '缺少用户名，应该像 root@主机' })
  await shown.type('ssh -p 22 root@主机', 'ssh root@gpu.example.com')
  expect(shown.text()).not.toContain('缺少用户名')
  expect(reading()).not.toHaveProperty('aria-disabled')
})

it('editing the SSH command clears why reading its host keys failed', async () => {
  vi.spyOn(api, 'machineParse').mockResolvedValue({ host: '192.0.2.1', port: 2222, user: 'root' })
  vi.spyOn(api, 'machineScan').mockRejectedValue(new Error('连不上 192.0.2.1:2222：检查地址和端口'))
  const shown = mount(<ServersPlace store={store} />)
  await shown.settle()
  await shown.click('通过 SSH')
  await shown.type('ssh -p 22 root@主机', 'ssh -p 2222 root@192.0.2.1')
  await shown.click('读取主机指纹')
  expect(shown.text()).toContain('连不上 192.0.2.1:2222')
  await shown.type('ssh -p 22 root@主机', 'ssh -p 22 root@192.0.2.1')
  expect(shown.text()).not.toContain('连不上')
})

it('读取主机指纹 waits for an SSH command greyed in place, saying what it needs, and reads nothing when pressed', async () => {
  const scan = vi.spyOn(api, 'machineScan')
  const shown = mount(<ServersPlace store={store} />)
  await shown.settle()
  await shown.click('通过 SSH')
  const reading = shown.tagged('button').find((b) => b.class === 'pill primary')
  expect(reading).toMatchObject({ 'aria-disabled': 'true', 'data-tip': '先填写 SSH 登录命令' })
  expect(reading).not.toHaveProperty('disabled')
  await shown.click('读取主机指纹')
  expect(scan).not.toHaveBeenCalled()
})

it('offers opening a server beside joining one: the command for a server already there, or a remote machine to add', async () => {
  store.set({ place: { place: 'servers' } })
  const shown = mount(<ServersPlace store={store} />)
  await shown.settle()
  await shown.click('开一台服务器')
  expect(shown.text()).toContain('picreation-server serve --root ~/picreation-data')
  await shown.click('添加机器')
  expect(store.state.place).toEqual({ place: 'engines', section: 'engine', setting: 'add-machine', from: { place: 'servers' } })
})

it('says why a server cannot be added where it is added, and 详情 opens what the system said', async () => {
  const detail = 'net::ERR_CONNECTION_REFUSED'
  const add = vi.fn(() => Promise.reject(new Error(inFull(new Error('无法连接 https://gpu.example.com', { cause: new Error(detail) })))))
  Object.assign(servers!, { add })
  const shown = mount(<ServersPlace store={store} />)
  await shown.settle()
  await shown.click('通过网络')
  await shown.type(
    'https://服务器地址/i/…  或  https://服务器地址\n邀请码或配对码  123456\n桌面应用指纹  ABCD-…',
    'https://gpu.example.com 123456',
  )
  await shown.click('连接')
  expect([shown.text().includes('无法连接 https://gpu.example.com'), shown.text().includes(detail)]).toEqual([true, false])
  await shown.click('详情')
  expect(shown.text()).toContain(detail)
})

it('names 本机 once, with 当前 while the window is on it', async () => {
  const shown = mount(<ServersPlace store={store} />)
  await shown.settle()
  expect(shown.text()).toContain('本机当前')
  expect(shown.text()).not.toContain('这台电脑')
})
