import type { Session } from '@picreation/kernel/shared/api'
import type { ColabAccount, ColabStatus } from '@picreation/kernel/shared/calls/colab'
import type { MachineInfo, MachineState, MachinesState } from '@picreation/kernel/shared/calls/machines'
import { expect, it, vi } from 'vitest'
import { api } from '../../bridge'
import { mount } from '../../fakeDom'
import { placeAt } from '../../places/places'
import { PlaceScrollContext, type PlaceScroll } from '../../places/stepIn'
import { Store } from '../../store'
import { Engines } from './Engine'
import { machineLook, NextTry, Problem, REMOTE_MACHINES } from './Machines'

// The page in a browser on the kernel's machine: the page's modules read the window and location at import.
// React checks the window for a focused iframe on each commit, 添加机器 listens to it for Escape, and `act` warns unless
// told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const NOW = 1_000_000

it.each<[MachineState, string, string]>([
  [{ state: 'connecting' }, 'info', '连接中'],
  [{ state: 'connected' }, 'ok', '已连接'],
  [{ state: 'disconnected' }, 'neutral', '已断开'],
  [{ state: 'stopped' }, 'neutral', '已关机'],
  [{ state: 'failed', reason: '主机密钥变了' }, 'danger', '连接失败'],
  [{ state: 'lost', retries: 3, retryAt: NOW + 8000 }, 'warn', '连接中断'],
])('a machine %j shows as %s 「%s」', (state, tone, label) => {
  expect(machineLook(state)).toEqual({ tone, label })
})

it.each<[string, MachineState, string, string]>([
  ['counts down to the next try', { state: 'lost', retries: 0, retryAt: NOW + 1500 }, '2 秒', '下次重连'],
  ['says how many tries there were in its tip', { state: 'lost', retries: 3, retryAt: NOW + 8000 }, '8 秒', '下次重连，已重试 3 次'],
  ['says it is reconnecting once the time is up', { state: 'lost', retries: 3, retryAt: NOW - 200 }, '重连中', '下次重连，已重试 3 次'],
])('a lost connection’s badge %s', (_, state, text, tip) => {
  const shown = mount(<NextTry state={state} now={NOW} />)
  expect(shown.text()).toBe(text)
  expect(shown.tagged('span').map((s) => s['data-tip'])).toContain(tip)
})

const MACHINE: MachineInfo = {
  id: 'm-aaaaaaaaaa',
  name: '机房',
  transport: { kind: 'ssh', host: 'gpu.example.com', port: 10309, user: 'root', dataDir: '/workspace/picreation' },
  billed: true,
  rate: { amount: 2.6, currency: 'CNY' },
  state: { state: 'connected' },
  engines: [{ id: 'fake@m-aaaaaaaaaa', name: '演示后端', ready: true }],
  models: 14,
  gpus: [{ index: 0, name: 'RTX A6000', totalBytes: 48 * 2 ** 30, usedBytes: 21 * 2 ** 30 }],
  disk: { free: 318e9, size: 500e9 },
}

/**
 * The 引擎与平台 place with remote machines turned on as `remoteMachines` says, and a backend of `MACHINE`'s; `scroll` is
 * the place's scroll, as places/Stage.tsx gives it.
 */
function place(remoteMachines = true, scroll?: PlaceScroll, scopes = ['view', 'edit', 'run', 'own', 'admin']) {
  const session = {
    document: { nodes: {}, edges: {} },
    runs: [],
    llmSpent: [],
    spent: [],
    backend: {
      models: [],
      backends: [{ id: 'fake@m-aaaaaaaaaa', name: '演示后端（机房）', plugin: 'fake', machine: MACHINE.id, ready: true, offers: {} }],
    },
    plugins: { plugins: [] },
    contributions: { entries: [] },
    components: [],
    envs: [],
    gpu: { devices: [] },
    preferences: { remoteMachines },
    principal: { scopes },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  vi.spyOn(api, 'colabStatus').mockResolvedValue({
    available: true,
    added: false,
    name: 'Google Colab',
    cli: 'unknown',
    pending: [],
    held: [],
    busy: false,
  })
  const engines = <Engines store={store} />
  return { store, shown: mount(scroll ? <PlaceScrollContext value={scroll}>{engines}</PlaceScrollContext> : engines) }
}

it('asks for the machines once and shows each with its engines, and a machine’s backends not as this machine’s engines', async () => {
  const list = vi.spyOn(api, 'machinesList').mockResolvedValue({ keyProtection: 'keychain', machines: [MACHINE] })
  const { shown } = place()
  await shown.settle()
  expect(list).toHaveBeenCalledOnce()
  expect(shown.text()).toContain('机房')
  expect(shown.text()).toContain('已连接')
  expect(shown.text()).toContain('¥2.60/时')
  expect(shown.text()).not.toContain('演示后端（机房）')
  expect(shown.text()).not.toContain('未入钥匙串')
})

it('shows no machine while remote machines are off', async () => {
  const list = vi.spyOn(api, 'machinesList').mockClear()
  const { shown } = place(false)
  await shown.settle()
  expect(list).not.toHaveBeenCalled()
  expect(shown.said()).not.toContain('添加机器')
})

const COLAB: ColabStatus = { available: true, added: true, name: 'Google Colab', cli: 'ready', pending: [], held: [], busy: false }
const ACCOUNT: ColabAccount = { email: 'owner@example.test', sessions: [] }

async function colabPage(status: Partial<ColabStatus>) {
  vi.spyOn(api, 'machinesList').mockResolvedValue({ keyProtection: 'keychain', machines: [] })
  const { shown } = place()
  vi.spyOn(api, 'colabStatus').mockResolvedValue({ ...COLAB, ...status })
  await shown.settle()
  return shown
}

it('lets only the local owner add an existing CLI account after a read-only refresh', async () => {
  const configured = vi
    .spyOn(api, 'colabConfigure')
    .mockClear()
    .mockResolvedValue({ ...COLAB, account: ACCOUNT })
  vi.spyOn(api, 'colabRefresh').mockResolvedValue({ ...COLAB, account: ACCOUNT, added: false })
  const shown = await colabPage({ added: false, cli: 'unknown' })
  expect(shown.text()).toContain('Google Colab')
  expect(shown.text()).toContain('colab sessions')
  expect(shown.said()).not.toContain('添加 Colab')
  await shown.click('刷新账号')
  expect(shown.text()).toContain(ACCOUNT.email)
  expect(configured).not.toHaveBeenCalled()
  expect(shown.said()).not.toContain('预约 GPU')
  expect(shown.tagged('input').map((input) => input['aria-label'])).not.toContain('Colab 名称')
  await shown.click('添加 Colab')
  expect(configured).toHaveBeenCalledExactlyOnceWith('Google Colab')
  expect(shown.said()).toContain('预约 GPU')

  const member = place(true, undefined, ['view', 'edit', 'run', 'admin'])
  await member.shown.settle()
  expect(member.shown.text()).not.toContain('Google Colab')
})

it('starts Google sign-in only on request and lets the owner reserve immediately after OAuth', async () => {
  const login = vi.spyOn(api, 'colabLogin').mockResolvedValue({ ...COLAB, account: ACCOUNT })
  const configured = vi.spyOn(api, 'colabConfigure').mockClear()
  const refresh = vi
    .spyOn(api, 'colabRefresh')
    .mockClear()
    .mockResolvedValue({ ...COLAB, account: { ...ACCOUNT, balance: 0, rate: 1.25 } })
  const shown = await colabPage({ added: false, cli: 'login' })
  expect(login).not.toHaveBeenCalled()
  await shown.click('登录 Google')
  expect(login).toHaveBeenCalledExactlyOnceWith()
  expect(shown.text()).toContain(ACCOUNT.email)
  expect(shown.said()).toContain('预约 GPU')
  expect(shown.said()).not.toContain('添加 Colab')
  expect(configured).not.toHaveBeenCalled()
  expect(refresh).not.toHaveBeenCalled()
  await shown.click('刷新账号')
  expect(refresh).toHaveBeenCalledExactlyOnceWith()
  expect(shown.text()).toContain('剩余0 计算单元')
  expect(shown.text()).toContain('当前用量1.25 单元/时')
})

it('binds only the chosen idle session and detaches it without stopping the owner’s VM', async () => {
  const vm = { id: 'picked', name: '灯塔', gpu: 'L4', owned: false } as const
  const account = {
    ...ACCOUNT,
    sessions: [
      { id: 'busy', name: '剪辑', gpu: vm.gpu, busy: true },
      { id: vm.id, name: vm.name, gpu: vm.gpu, busy: false },
    ],
    warning: '暂时无法读取用量',
  }
  const bind = vi
    .spyOn(api, 'colabBind')
    .mockResolvedValueOnce({ ...COLAB, account, vm })
    .mockResolvedValue({ ...COLAB, account })
  const stop = vi.spyOn(api, 'colabRelease').mockClear().mockResolvedValue(COLAB)
  const shown = await colabPage({ account })
  expect(shown.text()).toContain(account.warning)
  await shown.click('绑定 剪辑')
  expect(bind).not.toHaveBeenCalled()
  await shown.click('绑定 灯塔')
  expect(bind).toHaveBeenCalledExactlyOnceWith(vm.id)
  expect(shown.text()).toContain('灯塔（L4）')
  expect(shown.text()).toContain('解绑都不会关机')
  expect(shown.said()).not.toContain('释放')
  await shown.click('解绑')
  expect(bind).toHaveBeenLastCalledWith(null)
  expect(stop).not.toHaveBeenCalled()
  expect(shown.said()).toContain('绑定 灯塔')
})

it('requires consent to spend, then lets the owner cancel a reservation between attempts', async () => {
  const wait = { id: 'lease', gpu: 'G4', kind: 'reserve', attempt: 2, nextAt: NOW + 60_000, until: NOW + 600_000 } as const
  const reserve = vi.spyOn(api, 'colabReserve').mockResolvedValue({
    ...COLAB,
    account: ACCOUNT,
    busy: true,
    waiting: wait,
    held: [{ id: wait.id, waiting: true }],
  })
  const cancel = vi
    .spyOn(api, 'colabRelease')
    .mockClear()
    .mockResolvedValue({ ...COLAB, account: ACCOUNT })
  const shown = await colabPage({ account: ACCOUNT })
  await shown.click('预约 GPU')
  await shown.fire('change', 'Colab 显卡', {}, { value: wait.gpu })
  await shown.type('Colab 重试间隔（秒）', '15')
  expect(shown.text()).toContain('每 15 秒重试一次')
  await shown.type('Colab 重试间隔（秒）', '')
  expect(shown.text()).toContain('5 秒后重试，间隔逐步延长至 5 分钟')
  expect(shown.text()).toContain('最多等待 24 小时')
  expect(reserve).not.toHaveBeenCalled()
  expect(shown.text()).toContain('消耗计算单元')
  expect(shown.text()).toContain('空闲 10 分钟')
  expect(shown.text()).toContain('60 分钟')
  await shown.click('确认预约')
  expect(reserve).toHaveBeenCalledExactlyOnceWith({ gpu: 'G4' })
  expect(shown.text()).toContain('已尝试 2 次')
  expect(shown.text()).not.toContain('生成中')
  await shown.click('取消等待')
  expect(cancel).toHaveBeenCalledExactlyOnceWith(wait.id)
  expect(shown.said()).toContain('预约 GPU')
})

it('reserves a scheduled GPU only when the fixed retry interval reaches five seconds', async () => {
  vi.useFakeTimers()
  try {
    vi.setSystemTime(new Date('2028-01-12T23:00'))
    const reserve = vi.spyOn(api, 'colabReserve').mockClear().mockResolvedValue(COLAB)
    const shown = await colabPage({ account: ACCOUNT })
    await shown.click('预约 GPU')
    await shown.fire('change', 'Colab 申请方式', {}, { value: 'later' })
    await shown.type('Colab 开始时间', '2028-01-13T01:20')
    await shown.type('Colab 重试间隔（秒）', '4')
    await shown.click('确认预约')
    expect(reserve).not.toHaveBeenCalled()
    expect(shown.text()).toContain('不小于 5 的整数')
    await shown.type('Colab 重试间隔（秒）', '5')
    expect(shown.text()).toContain('每 5 秒重试一次')
    expect(shown.text()).not.toContain('间隔逐步延长')
    expect(shown.text()).toContain('最多等待 24 小时')
    await shown.click('确认预约')
    expect(reserve).toHaveBeenCalledExactlyOnceWith({ gpu: 'T4', startAt: new Date('2028-01-13T01:20').getTime(), retrySeconds: 5 })
  } finally {
    vi.useRealTimers()
  }
})

it('warns before releasing a reserved GPU that is running a task', async () => {
  const vm = { id: 'lease', name: '灯塔', gpu: 'H100', owned: true, expiresAt: NOW + 60_000 } as const
  const release = vi.spyOn(api, 'colabRelease').mockClear().mockResolvedValue(COLAB)
  const shown = await colabPage({ busy: true, vm, held: [{ id: vm.id, reserved: true, running: true }] })
  expect(shown.text()).toContain('灯塔（H100）')
  await shown.click('释放')
  expect(shown.text()).toContain('中断正在生成的任务')
  await shown.click('取消')
  expect(release).not.toHaveBeenCalled()
  await shown.click('释放')
  await shown.click('确认释放')
  expect(release).toHaveBeenCalledExactlyOnceWith(vm.id)
})

it('keeps recovery on the billing link’s page even if the owner hid remote machines', async () => {
  vi.spyOn(api, 'machinesList').mockResolvedValue({ keyProtection: 'keychain', machines: [] })
  const { store, shown } = place(false)
  vi.spyOn(api, 'colabStatus').mockResolvedValue({ ...COLAB, available: false, pending: [{ id: 'stale', error: '未确认释放' }] })
  const release = vi
    .spyOn(api, 'colabRelease')
    .mockClear()
    .mockResolvedValue({ ...COLAB, available: false })
  await shown.settle(() => store.set({ place: { ...placeAt('engine'), setting: REMOTE_MACHINES } }))
  expect(shown.said()).toContain('已终止')
  expect(shown.said()).not.toContain('登录 Google')
  await shown.click('释放')
  expect(release).toHaveBeenCalledExactlyOnceWith('stale')
  expect(shown.text()).not.toContain('未确认释放')
})

it('keeps removal unavailable until each pending Colab GPU is released', async () => {
  const release = vi.spyOn(api, 'colabRelease').mockResolvedValue({
    available: true,
    added: true,
    name: 'Google Colab',
    cli: 'unknown',
    pending: [],
    held: [],
    busy: false,
  })
  const { shown } = place()
  const status = vi.spyOn(api, 'colabStatus').mockResolvedValue({
    available: true,
    added: true,
    name: 'Google Colab',
    cli: 'unknown',
    pending: [{ id: 'job-1' }],
    held: [],
    busy: false,
  })
  await shown.settle()
  expect(status).toHaveBeenCalled()
  expect(shown.text()).toContain('GPU 未释放')
  expect(shown.said()).not.toContain('已终止')
  await shown.click('释放')
  expect(release).toHaveBeenCalledWith('job-1')
})

it.each<[string, string, Partial<ColabStatus>]>([
  [
    'the CLI cannot be used',
    '无法检查 Google Colab CLI',
    { cli: 'missing', message: '无法检查 Google Colab CLI', detail: 'spawn colab EACCES' },
  ],
  [
    'its tasks cannot be read',
    '无法读取任务记录',
    { unread: { message: '无法读取任务记录', detail: 'spawn colab EACCES' }, blocked: true },
  ],
])('says why %s, with what the system said behind 详情', async (_, why, more) => {
  const colab = { available: true, added: true, name: 'Google Colab', cli: 'unknown' as const, pending: [], held: [], busy: false }
  const { shown } = place()
  vi.spyOn(api, 'colabStatus').mockResolvedValue({ ...colab, ...more })
  await shown.settle()
  expect(shown.text()).toContain(why)
  expect(shown.text()).not.toContain('EACCES')
  await shown.click('详情')
  expect(shown.text()).toContain('spawn colab EACCES')
})

it('leaves a Colab GPU nobody can tell of for the person to end there, and takes their word for it', async () => {
  const colab = { available: true, added: true, name: 'Google Colab', cli: 'unknown' as const, pending: [], held: [], busy: false }
  const error = '无法确认是否已释放，请在 Colab 的「管理会话」中查看'
  const { shown } = place()
  vi.spyOn(api, 'colabStatus').mockResolvedValue({ ...colab, pending: [{ id: 'job-1', error }] })
  const ended = vi.spyOn(api, 'colabEnded').mockResolvedValue(colab)
  await shown.settle()
  expect(shown.text()).toContain(error)
  expect(shown.links()).toContainEqual({ name: '打开 Colab', href: 'https://colab.research.google.com/' })

  await shown.click('已终止')

  expect(ended).toHaveBeenCalledExactlyOnceWith('job-1')
  expect(shown.text()).not.toContain(error)
})

it.each([
  ['is being given back', { releasing: true as const }, '释放中'],
  ['may still come', { releasing: true as const, confirming: true as const }, '正在确认释放'],
])('says on the Colab card that a GPU %s, not that it generates', async (_, gpu, label) => {
  const { shown } = place()
  vi.spyOn(api, 'colabStatus').mockResolvedValue({
    available: true,
    added: true,
    name: 'Google Colab',
    cli: 'unknown',
    pending: [],
    held: [{ id: 'job-1', ...gpu }],
    busy: true,
  })
  await shown.settle()
  expect(shown.text()).toContain(label)
  expect(shown.text()).not.toContain('生成中')
})

it('warns on each card when the keys are not in the system keychain', async () => {
  const state: MachinesState = { keyProtection: 'vault', machines: [MACHINE] }
  vi.spyOn(api, 'machinesList').mockResolvedValue(state)
  const { shown } = place()
  await shown.settle()
  expect(shown.text()).toContain('未入钥匙串')
})

it.each([
  ['waiting', '待更新'],
  ['switching', '更新中'],
] as const)('marks a machine whose worker is being updated (%s) 「%s」', async (update, label) => {
  vi.spyOn(api, 'machinesList').mockResolvedValue({ keyProtection: 'keychain', machines: [{ ...MACHINE, update }] })
  const { shown } = place()
  await shown.settle()
  expect(shown.text()).toContain(label)
})

it('shows the disk’s used and free space as labelled values, in the unit 检查 shows disks in', async () => {
  vi.spyOn(api, 'machinesList').mockResolvedValue({ keyProtection: 'keychain', machines: [MACHINE] })
  const { shown } = place()
  await shown.settle()
  expect(shown.text()).toContain('已用182.0 GB')
  expect(shown.text()).toContain('剩余318.0 GB')
})

it.each<[string, MachineInfo['gpus'], string]>([
  ['how many GPUs a machine has past one', [MACHINE.gpus![0]!, { ...MACHINE.gpus![0]!, index: 1 }], '共 2 块显卡'],
  ['a machine with none', [], '无显卡'],
])('marks on the card %s', async (_, gpus, label) => {
  vi.spyOn(api, 'machinesList').mockResolvedValue({ keyProtection: 'keychain', machines: [{ ...MACHINE, gpus }] })
  const { shown } = place()
  await shown.settle()
  expect(shown.text()).toContain(label)
})

it('removes a machine only once its card asked again', async () => {
  vi.spyOn(api, 'machinesList').mockResolvedValue({ keyProtection: 'keychain', machines: [MACHINE] })
  const removed = vi.spyOn(api, 'machinesRemove').mockResolvedValue(undefined)
  const { shown } = place()
  await shown.settle()
  await shown.click('移除')
  expect(removed).not.toHaveBeenCalled()
  expect(shown.text()).toContain('移除后，在这台机器上运行的任务会被取消')
  await shown.click('移除')
  expect(removed).toHaveBeenCalledExactlyOnceWith(MACHINE.id)
})

it.each([
  ['关机', true],
  ['取消', false],
])('a billed connected machine’s 关机 names the jobs it waits for, and %s shuts it down: %s', async (answer, shuts) => {
  vi.spyOn(api, 'machinesList').mockResolvedValue({ keyProtection: 'keychain', machines: [MACHINE] })
  vi.spyOn(api, 'machineJobs').mockResolvedValue({ running: 1, queued: 2 })
  const shutdown = vi.spyOn(api, 'machineShutdown').mockClear().mockResolvedValue(undefined)
  const { shown } = place()
  await shown.settle()
  await shown.click('关机')
  expect(shutdown).not.toHaveBeenCalled()
  expect(shown.text()).toContain('等 1 个运行中、2 个排队中的任务结束后关机')
  await shown.click(answer)
  expect(shutdown.mock.calls).toEqual(shuts ? [[MACHINE.id]] : [])
})

it.each<[MachineState['state'], string, MachineState]>([
  ['disconnected', '连接', { state: 'disconnected' }],
  ['stopped', '连接', { state: 'stopped' }],
  ['failed', '重试', { state: 'failed', reason: '主机密钥变了' }],
  ['connecting', '断开', { state: 'connecting' }],
  ['connected', '断开', { state: 'connected' }],
  ['lost', '断开', { state: 'lost', retries: 0, retryAt: 0 }],
])('a %s machine’s card offers 「%s」', async (_, label, state) => {
  vi.spyOn(api, 'machinesList').mockResolvedValue({ keyProtection: 'keychain', machines: [{ ...MACHINE, state }] })
  const { shown } = place()
  await shown.settle()
  const offered = ['连接', '重试', '断开'].filter((l) => shown.said().includes(l))
  expect(offered).toEqual([label])
})

it('shows the list the kernel tells after its own ask was refused, not the refusal', async () => {
  vi.spyOn(api, 'machinesList').mockRejectedValue(new Error('远程机器没有打开'))
  const { store, shown } = place()
  await shown.settle()
  expect(shown.text()).toContain('无法读取远程机器：远程机器没有打开')
  await shown.settle(() => store.set({ machines: { keyProtection: 'keychain', machines: [MACHINE] } }))
  expect(shown.text()).not.toContain('无法读取远程机器')
  expect(shown.text()).toContain('机房')
})

it('keeps a list the kernel told while its own ask was under way', async () => {
  let answer = (_: MachinesState) => undefined as void
  vi.spyOn(api, 'machinesList').mockReturnValue(new Promise((resolve) => (answer = resolve)))
  const { store, shown } = place()
  const told: MachinesState = { keyProtection: 'keychain', machines: [{ ...MACHINE, name: '新名字' }] }
  await shown.settle(() => store.set({ machines: told }))
  await shown.settle(() => answer({ keyProtection: 'keychain', machines: [MACHINE] }))
  expect(store.state.machines).toBe(told)
})

it('shows a billed machine’s session cost against its cap, how long it ran, and why its shutdown failed', async () => {
  const billing: MachineInfo = {
    ...MACHINE,
    cap: { amount: 30, currency: 'CNY' },
    session: { startedAt: 0, runSeconds: 0, standingSeconds: 3 * 3600, cost: { amount: 7.8, currency: 'CNY' } },
    state: { state: 'lost', retries: 0, retryAt: 0 },
    idle: { since: 0, shutdownAt: null, shutdown: { at: 0, failed: 'poweroff: Access denied' } },
    budgetCounted: false,
  }
  vi.spyOn(api, 'machinesList').mockResolvedValue({ keyProtection: 'keychain', machines: [billing] })
  const { shown } = place()
  await shown.settle()
  expect(shown.text()).toContain('¥7.80 / ¥30.00')
  expect(shown.text()).toContain('3 小时')
  expect(shown.text()).toContain('计费中')
  expect(shown.text()).toContain('不计预算')
  expect(shown.text()).toContain('关机失败：poweroff: Access denied')
})

type Shown = ReturnType<typeof place>['shown']

/** Types `text` into the card's field `label` and presses Enter. */
const typeIn = (label: string, text: string) => async (shown: Shown) => {
  await shown.type(label, text)
  await shown.fire('keydown', label, { key: 'Enter' })
}

it.each<[string, (shown: Shown) => Promise<void>, object]>([
  ['a rate typed', typeIn('每小时费用', '3.2'), { rate: { amount: 3.2, currency: 'CNY' } }],
  ['the rate taken away, and with it the cap', typeIn('每小时费用', ''), { rate: null, cap: null }],
  ['a cap typed, in the rate’s currency', typeIn('花费上限', '50'), { cap: { amount: 50, currency: 'CNY' } }],
  ['idle shutdown turned on', (shown) => shown.click('空闲关机'), { idleShutdown: true }],
  ['five idle minutes more', (shown) => shown.click('多 5 分钟'), { idleMinutes: 20 }],
])('saves %s on the card', async (_, change, saved) => {
  vi.spyOn(api, 'machinesList').mockResolvedValue({ keyProtection: 'keychain', machines: [MACHINE] })
  const settings = vi.spyOn(api, 'machineSettings').mockResolvedValue(undefined)
  const { shown } = place()
  await shown.settle()
  await change(shown)
  expect(settings).toHaveBeenCalledExactlyOnceWith(MACHINE.id, saved)
})

it('keeps a server’s billing as it was opened with, changing nothing on its card', async () => {
  const served: MachineInfo = {
    ...MACHINE,
    transport: {
      kind: 'ssh',
      host: 'gpu.example.com',
      port: 10309,
      user: 'root',
      dataDir: '/workspace/picreation',
      server: { port: 47610, tls: { mode: 'ssh' } },
    },
    idleShutdown: true,
    idleMinutes: 20,
  }
  vi.spyOn(api, 'machinesList').mockResolvedValue({ keyProtection: 'keychain', machines: [served] })
  const settings = vi.spyOn(api, 'machineSettings').mockResolvedValue(undefined)
  const { shown } = place()
  await shown.settle()
  await shown.click('多 5 分钟')
  expect(shown.said()).not.toContain('空闲关机')
  expect(shown.text()).toContain('空闲关机20 分钟')
  expect(settings).not.toHaveBeenCalled()
})

it('the owner’s server card counts the waiting downloads and dropped workflows as 请求', async () => {
  const { store, shown } = place()
  store.set({
    server: { name: '书房', role: 'owner' },
    serverState: {
      online: true,
      view: { gpus: [], busy: false, queued: 0, positions: [], disk: { free: 0, size: 0 }, waiting: 3 },
    } as never,
  })
  await shown.settle()
  expect([shown.text().includes('请求3'), shown.text().includes('下载请求')]).toEqual([true, false])
})

it.each<[string, number, string | undefined]>([
  ['one that fits its lines has no tip, as it shows whole', 20, undefined],
  ['one its lines cut has the whole of it as its tip', 120, '连不上 192.0.2.1:2222：检查地址和端口'],
])('an error on a machine card: %s', async (_, scrollHeight, tip) => {
  const text = '连不上 192.0.2.1:2222：检查地址和端口'
  const shown = mount(<Problem why={text} />)
  await shown.fire('pointerover', 'machine-problem', {}, { scrollHeight, clientHeight: 20 })
  expect(shown.tagged('p')[0]?.['data-tip']).toBe(tip)
})

it('adding a machine opens at its top, and cancelling it comes back to 远程机器, where adding one began, not to where the place was', async () => {
  vi.spyOn(api, 'machinesList').mockResolvedValue({ keyProtection: 'keychain', machines: [MACHINE] })
  // The place scrolled down to the tile that adds one, and where it is moved to.
  const moved: number[] = []
  const { shown } = place(true, { top: () => 640, to: (top) => void moved.push(top) })
  await shown.settle()
  await shown.click('添加机器ssh')
  await shown.click('取消')
  expect([moved, shown.scrolled().map((s) => [s.attrs.class, s.times])]).toEqual([[0], [['engines-machines', 1]]])
})

it.each([
  ['restarts it from the machine’s card', { unanswered: true as const }, true],
  ['offers nothing on a machine that says none has', {}, false],
])('an engine that has not stopped: %s', async (_, mark, offered) => {
  vi.spyOn(api, 'machinesList').mockResolvedValue({ keyProtection: 'keychain', machines: [{ ...MACHINE, ...mark }] })
  const restarted = vi.spyOn(api, 'machineRestartEngine').mockClear().mockResolvedValue(undefined)
  const { shown } = place()
  await shown.settle()
  expect([shown.text().includes('引擎还没有停止'), shown.said().includes('重新启动引擎')]).toEqual([offered, offered])
  if (offered) await shown.click('重新启动引擎')
  expect(restarted.mock.calls).toEqual(offered ? [[MACHINE.id]] : [])
})

it('a member reads on the server’s card that its engine has not stopped, with no button for it', async () => {
  const { store, shown } = place()
  store.set({
    server: { name: '书房', role: 'member' },
    serverState: {
      online: true,
      view: { gpus: [], busy: true, unanswered: 'gpu', queued: 1, positions: [], disk: { free: 0, size: 0 }, waiting: 0 },
    } as never,
  })
  await shown.settle()
  expect([shown.text().includes('引擎还没有停止'), shown.said().includes('重新启动引擎')]).toEqual([true, false])
})
