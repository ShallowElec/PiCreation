import type { Session } from '@picreation/kernel/shared/api'
import type { MachineInfo, MachineInstallStep, MachineProbe } from '@picreation/kernel/shared/calls/machines'
import { KernelError } from '@picreation/kernel/shared/rpc'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { api } from '../../bridge'
import { mount } from '../../fakeDom'
import { holdModal, ownsKeys } from '../../modal'
import { Store } from '../../store'
import { AddMachine, installOptions } from './AddMachine'
import { Engines } from './Engine'
import { ADD_MACHINE } from './Machines'

// The page in a browser on the kernel's machine: the page's modules read the window and location at import.
// React checks the window for a focused iframe on each commit, 添加机器 listens to it for Escape, and `act` warns
// unless told it runs in a test.
const keys = vi.hoisted(() => {
  const listeners = new Set<(e: { key: string }) => void>()
  vi.stubGlobal('window', {
    HTMLIFrameElement: class {},
    addEventListener: (type: string, listener: (e: { key: string }) => void) => type === 'keydown' && listeners.add(listener),
    removeEventListener: (_: string, listener: (e: { key: string }) => void) => listeners.delete(listener),
  })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  return listeners
})

const FORM = { dataDir: '/workspace/picreation', rate: '', cap: '', currency: 'CNY', idleMinutes: 15, idleShutdown: true }
const PLAIN = { dataDir: '/workspace/picreation', idleMinutes: 15, idleShutdown: true }

it.each([
  ['no rate: not billed', {}, PLAIN],
  ['idle shutdown turned off: off', { idleShutdown: false }, { ...PLAIN, idleShutdown: false }],
  ['a rate: billed at it', { rate: '2.6' }, { ...PLAIN, rate: { amount: 2.6, currency: 'CNY' } }],
  [
    'a rate and a cap: both in the currency chosen',
    { rate: '２.6', cap: '30', currency: 'USD' },
    { ...PLAIN, rate: { amount: 2.6, currency: 'USD' }, cap: { amount: 30, currency: 'USD' } },
  ],
  ['a cap without a rate: none, as only a billed machine has one', { cap: '30' }, PLAIN],
  ['a folder that is not absolute: why not', { dataDir: 'picreation' }, '数据文件夹要写完整路径，以 / 开头。'],
  ['a rate that is no number: why not', { rate: '两块' }, '每小时费用要填正数，不计费就留空。'],
  ['a cap that is no number: why not', { rate: '2.6', cap: '三十' }, '花费上限要填正数，不限就留空。'],
])('install options with %s', (_, patch, options) => {
  expect(installOptions({ ...FORM, ...patch })).toEqual(options)
})

const TARGET = { host: 'gpu.example.com', port: 10309, user: 'root' }
const COMMAND = 'ssh -p 10309 root@gpu.example.com'
const DRAFT = 'm-bbbbbbbbbb'
const KEYS = { draft: DRAFT, keys: [{ type: 'ED25519', fingerprint: 'SHA256:pinnedkey' }] }
const PROBE: MachineProbe = {
  arch: 'x86_64',
  kernel: '5.15.0',
  glibc: '2.35',
  gpus: [{ name: 'RTX A6000', memoryMiB: 49140, driver: '550.54', computeCap: '8.6' }],
  cuda: '12.4',
  disks: [{ filesystem: 'overlay', mount: '/workspace', size: 500e9, free: 318e9, writable: true }],
  python: null,
  torch: null,
  uv: null,
  urls: [],
  dataDir: '/workspace/picreation',
}

beforeEach(() => {
  vi.restoreAllMocks()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
})
afterEach(() => vi.useRealTimers())

/** The owner's page on their own machine, with remote machines turned on. */
function owner(remoteMachines = true) {
  const session = {
    document: { nodes: {}, edges: {} },
    runs: [],
    llmSpent: [],
    spent: [],
    backend: { models: [], backends: [] },
    plugins: { plugins: [] },
    contributions: { entries: [] },
    components: [],
    envs: [],
    gpu: { devices: [] },
    preferences: { remoteMachines },
    principal: { scopes: ['own', 'admin'] },
  }
  return new Store(session as unknown as Session, { state: 'idle' })
}

/** 添加机器 with the kernel's answers for a machine that is reached, whose keys are read and that is trusted and probed. */
function adding() {
  const calls = {
    parse: vi.spyOn(api, 'machineParse').mockResolvedValue(TARGET),
    scan: vi.spyOn(api, 'machineScan').mockResolvedValue(KEYS),
    trust: vi.spyOn(api, 'machineTrust').mockResolvedValue(undefined),
    probe: vi.spyOn(api, 'machineProbe').mockResolvedValue(PROBE),
  }
  const store = owner()
  const done = vi.fn()
  const shown = mount(<AddMachine store={store} onDone={done} />)
  /** Types `text` as the ssh command and waits past the pause after which the machine's keys are read. */
  const command = async (text: string) => {
    await shown.type('ssh -p 10309 root@主机', text)
    await shown.settle(() => vi.advanceTimersByTime(600))
  }
  /** Trusts the machine `COMMAND` reaches, with `password`. */
  const trust = async (password: string) => {
    await command(COMMAND)
    await shown.type('登录密码，不会保存', password)
    await shown.click('指纹和服务商页面上的一致')
    await shown.click('信任并连接')
  }
  return { shown, calls, command, trust, done, store }
}

it('asks whether the fingerprint matches the provider’s page only once it has been read', async () => {
  const { shown, command } = adding()
  expect(shown.text()).not.toContain('指纹和服务商页面上的一致')
  await command(COMMAND)
  expect(shown.text()).toContain('指纹和服务商页面上的一致')
})

it('Escape on 添加机器 goes back to 引擎与平台, as its ‹ does, and leaves the place to the next Escape', async () => {
  // Held as the place holds it while it shows (places/Stage.tsx).
  const place = holdModal('place')
  try {
    const { shown, done } = adding()
    expect(ownsKeys('place')).toBe(false)
    await shown.settle(() => [...keys].forEach((listener) => listener({ key: 'Escape' })))
    expect(done).toHaveBeenCalledOnce()
  } finally {
    place()
  }
})

it.each([true, false])(
  'opened by a link, 引擎与平台 shows 添加机器 at once, and leaving it shows the remote machines with the way back kept when the preference is %s',
  async (remoteMachines) => {
    vi.spyOn(api, 'machinesList').mockResolvedValue({ keyProtection: 'keychain', machines: [] })
    const store = owner(remoteMachines)
    store.set({ place: { place: 'engines', section: 'engine', setting: ADD_MACHINE, from: { place: 'servers' } } })
    const shown = mount(<Engines store={store} />)
    await shown.settle()
    const form = shown.said().includes('信任并连接')
    await shown.click('取消')
    expect([
      form,
      shown.text().includes('用你自己的或租用的 Linux 机器的显卡生成'),
      store.state.preferences.remoteMachines,
      store.state.place,
    ]).toEqual([true, true, remoteMachines, { place: 'engines', section: 'engine', setting: 'machines', from: { place: 'servers' } }])
  },
)

it('opens 添加机器 from a link while remote machines are off', async () => {
  const store = owner(false)
  store.set({ place: { place: 'engines', section: 'engine', setting: ADD_MACHINE, from: { place: 'servers' } } })
  const shown = mount(<Engines store={store} />)
  await shown.settle()
  expect(shown.said()).toContain('信任并连接')
})

it('what was typed is there again on coming back after Escape, and 取消 clears it', async () => {
  const { shown, calls, command, done, store } = adding()
  await shown.type('例如：A6000 租用', 'A6000')
  await command(COMMAND)
  await shown.settle(() => [...keys].forEach((listener) => listener({ key: 'Escape' })))
  // As 引擎与平台 draws the page again for its 添加机器.
  const back = async () => {
    shown.show(null)
    shown.show(<AddMachine store={store} onDone={done} />)
    await shown.settle()
    await shown.settle(() => vi.advanceTimersByTime(600))
  }
  await back()
  expect(shown.text()).toContain('SHA256:pinnedkey')
  expect(calls.scan).toHaveBeenLastCalledWith(expect.objectContaining({ name: 'A6000', host: TARGET.host }))
  await shown.click('取消')
  calls.scan.mockClear()
  await back()
  expect(shown.text()).not.toContain('gpu.example.com')
  expect(calls.scan).not.toHaveBeenCalled()
})

it('keeps the host keys read when an edit of the command reaches the same machine', async () => {
  const { shown, calls, command } = adding()
  await command(COMMAND)
  await command(`${COMMAND} `)
  expect(shown.text()).toContain('SHA256:pinnedkey')
  expect(calls.scan).toHaveBeenCalledOnce()
})

it('reads the host keys again from 重试 after a reading failed', async () => {
  const { shown, calls, command } = adding()
  calls.scan.mockRejectedValueOnce(new Error('连不上 gpu.example.com:10309'))
  await command(COMMAND)
  expect(shown.text()).toContain('连不上 gpu.example.com:10309')
  await shown.click('重试')
  expect(shown.text()).toContain('SHA256:pinnedkey')
})

it('sends the password to trust the machine once, and opens 检查 with the disks the machine has', async () => {
  const { shown, calls, trust } = adding()
  await trust('hunter2')
  expect(calls.trust).toHaveBeenCalledExactlyOnceWith(DRAFT, 'hunter2')
  expect(shown.text()).toContain('/workspace')
  await shown.click('返回')
  await shown.click('信任并连接')
  expect(calls.trust).toHaveBeenLastCalledWith(DRAFT, undefined)
})

it('shows each download source’s host once, with the addresses tested there in its tip', async () => {
  const { shown, calls, trust } = adding()
  calls.probe.mockResolvedValue({
    ...PROBE,
    urls: [
      { url: 'https://github.com/releases/a', reachable: true, seconds: 0.2 },
      { url: 'https://huggingface.co/x', reachable: true, seconds: 0.3 },
      { url: 'https://github.com/archive/b', reachable: false, seconds: null },
    ],
  })
  await trust('hunter2')
  expect(shown.text().split('github.com')).toHaveLength(2)
  expect(shown.text()).toContain('部分无法连接')
  expect(shown.tagged('span').find((s) => s['data-tip']?.includes('github.com'))?.['data-tip']).toBe(
    'https://github.com/releases/a\nhttps://github.com/archive/b  无法连接',
  )
})

it('keeps the host keys read when going back from 检查 to 连接', async () => {
  const { shown, calls, trust } = adding()
  await trust('hunter2')
  await shown.click('返回')
  await shown.settle(() => vi.advanceTimersByTime(600))
  expect(calls.scan).toHaveBeenCalledOnce()
  expect(shown.text()).toContain('SHA256:pinnedkey')
})

it('shows a refused trust in the kernel’s words on 连接 and keeps 检查 closed', async () => {
  const { shown, calls, trust } = adding()
  calls.trust.mockRejectedValue(new Error('这台机器还不认识这台电脑的密钥，需要输入一次密码'))
  await trust('')
  expect(shown.text()).toContain('这台机器还不认识这台电脑的密钥，需要输入一次密码')
  expect(calls.probe).not.toHaveBeenCalled()
  expect(shown.said()).not.toContain('安装')
})

/** The add flow at 安装, which the kernel tells the parts of (`tell`) until it `finish`es. */
async function installing() {
  const heard = new Set<(part: MachineInstallStep) => void>()
  vi.spyOn(api, 'on').mockImplementation(((channel: string, listener: (part: MachineInstallStep) => void) => {
    if (channel !== 'machineInstall') return () => undefined
    heard.add(listener)
    return () => heard.delete(listener)
  }) as typeof api.on)
  const { promise, resolve: finish, reject: fail } = Promise.withResolvers<MachineInfo>()
  const install = vi.spyOn(api, 'machineInstall').mockReturnValue(promise)
  const { shown, trust, done } = adding()
  await shown.type('例如：A6000 租用', '机房')
  await trust('hunter2')
  await shown.click('安装')
  const tell = (part: Omit<MachineInstallStep, 'draft'>) => shown.settle(() => heard.forEach((h) => h({ draft: DRAFT, ...part })))
  const progress = () => Number(shown.tagged('span').find((s) => s.role === 'progressbar')?.['aria-valuenow'])
  return { shown, install, tell, progress, done, finish, fail }
}

it('installs with idle shutdown on after the minutes shown, as 检查 shows it switched on unless turned off', async () => {
  const { shown, install } = await installing()
  expect(install).toHaveBeenCalledExactlyOnceWith(DRAFT, { dataDir: '/workspace/picreation', idleMinutes: 15, idleShutdown: true })
  expect(String(shown.tagged('button').find((b) => b['aria-label'] === '空闲关机')?.['aria-checked'])).toBe('true')
})

it.each([
  [
    'the kernel’s sentence',
    new KernelError('refused', '没有权限写入这台机器上的「/data」', {
      detail: 'mkdir: cannot create directory ‘/data’: Permission denied',
    }),
    '没有权限写入这台机器上的「/data」',
    'mkdir: cannot create directory ‘/data’: Permission denied',
  ],
  ['that it did not go through', new TypeError('Failed to fetch'), '操作未完成，请重试', 'Failed to fetch'],
])('a machine that could not be added says %s, with what the system said behind 详情', async (_, error, sentence, said) => {
  const { shown, fail } = await installing()
  await shown.settle(() => fail(error))
  expect(shown.text()).toContain(sentence)
  expect(shown.text()).not.toContain(said)
  await shown.click('详情')
  expect(shown.text()).toContain(said)
})

it('fills the install’s parts as the kernel tells them, then shows the machine 完成', async () => {
  const { shown, tell, progress, finish } = await installing()
  await tell({ step: 'node', state: 'done', seconds: 12 })
  await tell({ step: 'bundle', state: 'running' })
  expect(progress()).toBe(50)
  expect(shown.text()).toContain('12 秒')
  await shown.settle(() =>
    finish({
      id: DRAFT,
      name: '机房',
      transport: { kind: 'ssh', ...TARGET, dataDir: '/workspace/picreation' },
      billed: false,
      idleMinutes: 15,
      state: { state: 'connected' },
      engines: [],
      models: 0,
      gpus: [],
    }),
  )
  expect(shown.text()).toContain('机房')
  expect(shown.said()).toContain('完成')
  // Saved with idle shutdown off, the machine is not said to shut down after its minutes.
  expect(shown.text()).toContain('空闲不关机')
  expect(shown.text()).not.toContain('空闲 15 分钟关机')
})

it('fills the bundle’s part by the bytes sent, with their speed and the time left, and names where Node came from', async () => {
  const { shown, tell, progress } = await installing()
  await tell({ step: 'node', state: 'done', seconds: 12, source: 'npmmirror.com' })
  await tell({ step: 'bundle', state: 'running', size: 8e6, sent: 6e6, bytesPerSecond: 1e6 })

  // Node done, three quarters of the bundle sent, the start not begun: (1 + 0.75 + 0) / 3.
  expect(progress()).toBe(58)
  for (const told of ['npmmirror.com', '6 MB', '1 MB/s', '2 秒']) expect(shown.text()).toContain(told)
})

it('keeps what was typed in 检查 on going back to 连接 and trusting the machine again', async () => {
  const install = vi.spyOn(api, 'machineInstall').mockReturnValue(new Promise(() => undefined))
  const { shown, trust } = adding()
  await trust('hunter2')
  await shown.type('不计费', '2.6')
  await shown.click('返回')
  await shown.click('信任并连接')
  await shown.click('安装')
  expect(install).toHaveBeenCalledWith(DRAFT, expect.objectContaining({ rate: { amount: 2.6, currency: 'CNY' } }))
})

it('asks before Escape leaves an install under way, and leaves only once told to', async () => {
  const place = holdModal('place')
  try {
    const { shown, done } = await installing()
    await shown.settle(() => [...keys].forEach((listener) => listener({ key: 'Escape' })))
    expect(done).not.toHaveBeenCalled()
    expect(shown.text()).toContain('安装还没完成')
    await shown.click('离开')
    expect(done).toHaveBeenCalledOnce()
  } finally {
    place()
  }
})
