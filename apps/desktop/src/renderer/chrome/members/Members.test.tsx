import type { Session } from '@picreation/kernel/shared/api'
import { ROLES } from '@picreation/kernel/shared/auth'
import type { RequestedDownload } from '@picreation/kernel/shared/calls/worker'
import { catalogue } from '@picreation/kernel/shared/catalogue'
import type { MemberInfo } from '@picreation/kernel/shared/gateway'
import { pageAction, pageCaller, Views } from '@picreation/kernel/testing'
import { act } from 'react'
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { api } from '../../bridge'
import { mount } from '../../fakeDom'
import { gateway } from '../../gateway'
import { jump } from '../../places/places'
import { Store } from '../../store'
import { gpuTime, Members } from './Members'
import { fileFormat } from './Requests'

/** The gateway's event stream: `tell` sends its listeners an event on `channel`. */
const stream = vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { origin: 'https://gpu.example' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const listening = new Map<string, Set<(event: { data: string }) => void>>()
  vi.stubGlobal(
    'EventSource',
    class {
      addEventListener(channel: string, listener: (event: { data: string }) => void) {
        listening.set(channel, (listening.get(channel) ?? new Set()).add(listener))
      }
      removeEventListener(channel: string, listener: (event: { data: string }) => void) {
        listening.get(channel)?.delete(listener)
      }
    },
  )
  vi.stubGlobal('fetch', () => Promise.resolve(new Response('{}')))
  return {
    tell: (channel: string, payload: unknown) => listening.get(channel)?.forEach((heard) => heard({ data: JSON.stringify(payload) })),
  }
})

const desk = vi.hoisted((): { shell: unknown } => ({ shell: undefined }))
vi.mock(import('../../shell'), async (original) => ({
  ...(await original()),
  get serverShell() {
    return desk.shell as never
  },
}))

const toasted = vi.hoisted(() => vi.fn())
vi.mock(import('../../toast'), async (original) => ({ ...(await original()), toast: toasted }))

// No one has an agent token unless a test gives them one.
beforeEach(() => {
  vi.spyOn(gateway, 'agentTokens.list').mockResolvedValue([])
})

/** The store of the server's owner's page. */
const ownerStore = () =>
  new Store(
    {
      runs: [],
      contributions: { entries: [] },
      principal: { scopes: [...ROLES.owner] },
      server: { name: '机房', role: 'owner' },
    } as unknown as Session,
    { state: 'idle' },
  )

const OWNER_ID = 'a'.repeat(16)
const MEMBER_ID = 'b'.repeat(16)
const person = (id: string, name: string, role: MemberInfo['role']): MemberInfo => ({
  id,
  name,
  role,
  disabled: false,
  createdAt: 1,
  devices: [],
  online: false,
})

it('counts the owner’s GPU time, cost and jobs waiting with those of their desktop, the worker’s admin', async () => {
  vi.spyOn(gateway, 'members.list').mockResolvedValue([person(OWNER_ID, '阿明', 'owner'), person(MEMBER_ID, '小红', 'member')])
  const job = (account: string) => ({
    id: `j-${account}`,
    account: { id: account, name: account },
    kind: 'image',
    model: 'm',
    state: 'queued',
  })
  const answers: Record<string, unknown> = {
    usage: [
      { account: OWNER_ID, gpuSeconds: 1800, jobs: 1 },
      { account: 'owner', gpuSeconds: 1800, jobs: 1 },
      { account: MEMBER_ID, gpuSeconds: 7200, jobs: 2 },
    ],
    jobsList: { jobs: [], queue: [job('owner'), job(OWNER_ID), job(MEMBER_ID)] },
    workerHello: { rate: { amount: 2, currency: 'CNY' } },
    downloadsRequested: [],
  }
  vi.spyOn(api, 'serverWorker').mockImplementation((name) => Promise.resolve(answers[name]))
  const page = mount(<Members store={ownerStore()} />)
  await page.settle()
  const [owner, member] = page.text().split('小红')
  expect(owner).toContain('本月显卡时长1 小时本月花费¥2.00排队任务2')
  expect(member).toContain('本月显卡时长2 小时本月花费¥4.00排队任务1')
})

it('lists a member’s requested download with its format, that it waits, who asked and where from, and approves it through the worker', async () => {
  vi.spyOn(gateway, 'members.list').mockResolvedValue([person(OWNER_ID, '阿明', 'owner'), person(MEMBER_ID, '小红', 'member')])
  const asked: RequestedDownload = {
    id: 'r1',
    account: { id: MEMBER_ID, name: '小红' },
    name: '像素',
    file: 'hub/pixel.ckpt',
    sources: ['https://hub.example/files/pixel.ckpt'],
    at: 1,
    pickle: true,
  }
  const answers: Record<string, unknown> = { usage: [], jobsList: { jobs: [], queue: [] }, workerHello: {}, downloadsRequested: [asked] }
  const calls = vi.spyOn(api, 'serverWorker').mockImplementation((name) => Promise.resolve(answers[name]))
  const page = mount(<Members store={ownerStore()} />)
  await page.settle()
  expect(page.text()).toContain('像素CKPT等待批准请求者小红')
  expect(page.text()).toContain('hub.example')
  await page.click('批准')
  expect(calls).toHaveBeenCalledWith('downloadsApprove', ['r1'])
})

it.each([
  ['批准', 'downloadsApprove'],
  ['拒绝', 'downloadsDecline'],
])(
  'the owner %s a member’s workflow from the request list, named as a waiting workflow with its engine, which says so',
  async (action, call) => {
    vi.spyOn(gateway, 'members.list').mockResolvedValue([person(OWNER_ID, '阿明', 'owner'), person(MEMBER_ID, '小红', 'member')])
    const asked: RequestedDownload = {
      id: 'w1',
      account: { id: MEMBER_ID, name: '小红' },
      name: '线稿上色',
      sources: [],
      engine: 'ComfyUI',
      at: 1,
      pickle: false,
      workflow: true,
    }
    const answers: Record<string, unknown> = { usage: [], jobsList: { jobs: [], queue: [] }, workerHello: {}, downloadsRequested: [asked] }
    const calls = vi.spyOn(api, 'serverWorker').mockImplementation((name) => Promise.resolve(answers[name]))
    const page = mount(<Members store={ownerStore()} />)
    await page.settle()
    expect(page.text()).toContain('线稿上色工作流等待批准请求者小红引擎ComfyUI')
    await page.click(action)
    expect(calls).toHaveBeenCalledWith(call, ['w1'])
    expect(toasted).toHaveBeenLastCalledWith(`已${action}「线稿上色」`)
  },
)

it('restoring an archived member says they sign in again only with a new invite, which its notice makes', async () => {
  const archived = { ...person(MEMBER_ID, '小红', 'member'), disabled: true, archived: { folder: '小红-2026-12-01', at: 1 } }
  vi.spyOn(gateway, 'members.list').mockResolvedValue([person(OWNER_ID, '阿明', 'owner'), archived])
  vi.spyOn(api, 'serverWorker').mockRejectedValue(new Error('worker away'))
  const restored = vi.spyOn(gateway, 'members.restore').mockResolvedValue(undefined as never)
  const invited = vi.spyOn(gateway, 'members.reinvite').mockResolvedValue({ code: '123456', path: '/i/x', expiresAt: Date.now() + 60_000 })
  const page = mount(<Members store={ownerStore()} />)
  await page.settle()
  await page.click('恢复：之后用新邀请登录')
  const [said, , offer] = toasted.mock.calls.at(-1) as [string, number, { label: string; run(): void }]
  await page.settle(() => offer.run())
  expect({ said, offer: offer.label, restored: restored.mock.calls, invited: invited.mock.calls }).toEqual({
    said: '已恢复「小红」，需重新邀请',
    offer: '重新邀请',
    restored: [[MEMBER_ID]],
    invited: [[MEMBER_ID]],
  })
})

it.each([
  [0, '0 分'],
  [59, '不到 1 分'],
  [3600, '1 小时'],
])('reads %i seconds of GPU time as 「%s」', (seconds, text) => {
  expect(gpuTime(seconds)).toBe(text)
})

it.each([
  ['hub/flux.safetensors', 'SafeTensors'],
  ['hub/flux-q8.GGUF', 'GGUF'],
  ['hub/vae.onnx', 'ONNX'],
  ['hub/weights', null],
])('names the format of a requested %s by its extension: %s', (file, format) => {
  expect(fileFormat(file)).toBe(format)
})

it.each([
  ['停用', 'members.disable'],
  ['重新邀请', 'members.reinvite'],
] as const)('%s a member only once the row asked again', async (action, call) => {
  vi.spyOn(gateway, 'members.list').mockResolvedValue([person(OWNER_ID, '阿明', 'owner'), person(MEMBER_ID, '小红', 'member')])
  vi.spyOn(api, 'serverWorker').mockRejectedValue(new Error('worker away'))
  const made = vi.spyOn(gateway, call).mockResolvedValue({ code: '123456', path: '/i/x', expiresAt: 0 } as never)
  const page = mount(<Members store={ownerStore()} />)
  await page.settle()
  await page.click(action)
  expect(made).not.toHaveBeenCalled()
  await page.click(action)
  expect(made).toHaveBeenCalledExactlyOnceWith(MEMBER_ID)
})

it('invites through the system’s dialog in the desktop app, also again, and shows nothing once that is cancelled', async () => {
  const xiaohong = person(MEMBER_ID, '小红', 'member')
  vi.spyOn(gateway, 'members.list').mockResolvedValue([person(OWNER_ID, '阿明', 'owner'), xiaohong])
  vi.spyOn(api, 'serverWorker').mockRejectedValue(new Error('worker away'))
  const onPage = [vi.spyOn(gateway, 'members.invite'), vi.spyOn(gateway, 'members.reinvite')]
  onPage.forEach((call) => call.mockClear())
  const made = { code: '123456', path: '/i/x', expiresAt: Date.now() + 60_000 }
  const invite = vi.fn(async (_name: string) => null as { member: MemberInfo; invite: typeof made } | null)
  const reinvite = vi.fn(async (_id: string) => made)
  desk.shell = { version: 6, invite, reinvite }
  onTestFinished(() => void (desk.shell = undefined))
  const page = mount(<Members store={ownerStore()} />)
  await page.settle()
  await page.type('成员的名字', '小丽')
  await page.click('邀请')
  expect(page.text()).not.toContain('的邀请，')
  invite.mockResolvedValueOnce({ member: person('c'.repeat(16), '小丽', 'member'), invite: made })
  await page.click('邀请')
  expect(page.text()).toContain('给 小丽 的邀请')
  await page.click('重新邀请')
  expect(page.text()).toContain('给 小红 的邀请')
  expect([invite.mock.calls, reinvite.mock.calls]).toEqual([[['小丽'], ['小丽']], [[MEMBER_ID]]])
  expect(onPage.flatMap((call) => call.mock.calls)).toEqual([])
})

it('prepares an editable invitation or points out a member without issuing either invitation', async () => {
  const member = person(MEMBER_ID, '小红', 'member')
  vi.spyOn(gateway, 'members.list').mockResolvedValue([member])
  vi.spyOn(api, 'serverWorker').mockRejectedValue(new Error('worker away'))
  const invite = { code: '123456', path: '/i/new', expiresAt: Date.now() + 60_000 }
  const make = vi.spyOn(gateway, 'members.invite').mockResolvedValue({ member: person('c', '小丽', 'member'), invite })
  const again = vi.spyOn(gateway, 'members.reinvite').mockResolvedValue(invite)
  const store = ownerStore()
  const views = new Views({
    present: () => true,
    emit: ({ target }) => {
      if (target.kind === 'place') jump(store, target)
    },
  })
  views.report('page', { viewport: { x: 0, y: 0, width: 620, height: 480, zoom: 1 }, selection: [], focused: true })
  const ctx = pageCaller()
  const point = (id: string, value: string) =>
    pageAction(
      catalogue({}).find((entry) => entry.id === id)!,
      [value],
      ctx,
      views,
    )
  await point('members.invite', '小李')
  const page = mount(<Members store={store} />)
  await page.settle()
  expect(page.valueOf('成员的名字')).toBe('小李')
  expect(make).not.toHaveBeenCalled()
  await page.type('成员的名字', '小丽')
  await page.click('邀请')
  expect(make).toHaveBeenCalledExactlyOnceWith('小丽')
  expect(page.text()).toContain('给 小丽 的邀请')
  await act(async () => {
    await point('members.reinvite', MEMBER_ID)
  })
  expect(page.scrolled()).toContainEqual(expect.objectContaining({ attrs: expect.objectContaining({ 'aria-current': true }) }))
  expect(again).not.toHaveBeenCalled()
  expect(page.text()).toContain('给 小丽 的邀请')
  expect(JSON.stringify(store.state)).not.toContain(invite.path)
})

it('keeps an invite on screen until the member it invited is no longer invited, as once they redeemed it', async () => {
  const list = [person(OWNER_ID, '阿明', 'owner'), person(MEMBER_ID, '小红', 'member')]
  vi.spyOn(gateway, 'members.list').mockResolvedValue(list)
  vi.spyOn(api, 'serverWorker').mockRejectedValue(new Error('worker away'))
  vi.spyOn(gateway, 'members.reinvite').mockResolvedValue({ code: '123456', path: '/i/x', expiresAt: Date.now() + 60_000 })
  const page = mount(<Members store={ownerStore()} />)
  await page.settle()
  await page.click('重新邀请')
  await page.click('重新邀请')
  // The list read before the invite still has them signed in; the invite stays until the list shows them invited.
  const shown = [page.text().includes('给 小红 的邀请')]
  await page.settle(() => stream.tell('members', [list[0], { ...list[1], invited: Date.now() + 60_000 }]))
  shown.push(page.text().includes('给 小红 的邀请'))
  await page.settle(() => stream.tell('members', [list[0], { ...list[1], devices: [{ id: 'd1' }] }]))
  shown.push(page.text().includes('给 小红 的邀请'))
  expect(shown).toEqual([true, true, false])
})

it('shows and copies an invite with the certificate’s two fingerprints, named as 添加设备 names them', async () => {
  const pin = 'AB12-CD34-EF56-0789-AB12-CD34-EF56-0789'
  vi.spyOn(gateway, 'members.list').mockResolvedValue([person(OWNER_ID, '阿明', 'owner')])
  vi.spyOn(api, 'serverWorker').mockRejectedValue(new Error('worker away'))
  vi.spyOn(gateway, 'members.invite').mockResolvedValue({
    member: person(MEMBER_ID, '小红', 'member'),
    invite: { code: '123456', path: '/i/x', expiresAt: Date.now() + 60_000 },
  })
  const hello = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(() => Promise.resolve(Response.json({ fingerprints: { spki: pin, certificate: 'AB:CD' } })))
  onTestFinished(() => hello.mockRestore())
  const writeText = vi.fn(() => Promise.resolve())
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  const page = mount(<Members store={ownerStore()} />)
  await page.settle()
  await page.type('成员的名字', '小红')
  await page.click('邀请')
  await page.click('复制邀请')
  const named = [`桌面应用指纹${pin}`, '浏览器 SHA-256 指纹AB:CD']
  const copied = [`桌面应用指纹  ${pin}`, '浏览器 SHA-256 指纹  AB:CD']
  expect([named.map((line) => page.text().includes(line)), String(writeText.mock.calls[0]).split('\n').slice(-2)]).toEqual([
    [true, true],
    copied,
  ])
})

it('drops a member’s token revoked elsewhere as the gateway tells of it, and keeps its news from another member’s list', async () => {
  vi.spyOn(gateway, 'members.list').mockResolvedValue([person(OWNER_ID, '阿明', 'owner'), person(MEMBER_ID, '小红', 'member')])
  vi.spyOn(api, 'serverWorker').mockRejectedValue(new Error('worker away'))
  const token = { id: 't1', account: MEMBER_ID, name: '小红的 Cursor', scopes: ['view' as const], createdAt: 1, expiresAt: null }
  vi.spyOn(gateway, 'agentTokens.list').mockImplementation((account) => Promise.resolve(account === MEMBER_ID ? [token] : []))
  const page = mount(<Members store={ownerStore()} />)
  await page.settle()
  await page.settle(() => stream.tell('agentTokens', { account: OWNER_ID, tokens: [] }))
  expect(page.text()).toContain('小红的 Cursor')
  await page.settle(() => stream.tell('agentTokens', { account: MEMBER_ID, tokens: [] }))
  expect(page.text()).not.toContain('小红的 Cursor')
})

it('lists a member’s agent tokens to the owner, and revokes one once its row asked again', async () => {
  vi.spyOn(gateway, 'members.list').mockResolvedValue([person(OWNER_ID, '阿明', 'owner'), person(MEMBER_ID, '小红', 'member')])
  vi.spyOn(api, 'serverWorker').mockRejectedValue(new Error('worker away'))
  const token = {
    id: 't1',
    account: MEMBER_ID,
    name: '小红的 Cursor',
    scopes: ['view' as const],
    createdAt: 1,
    expiresAt: null,
    lastSeen: 2,
  }
  vi.spyOn(gateway, 'agentTokens.list').mockImplementation((account) => Promise.resolve(account === MEMBER_ID ? [token] : []))
  const revoked = vi.spyOn(gateway, 'agentTokens.revoke').mockResolvedValue(undefined)
  const page = mount(<Members store={ownerStore()} />)
  await page.settle()
  expect(page.text()).toContain('Agent 访问令牌小红的 Cursor仅查看')
  await page.click('撤销')
  await page.click('确认撤销')
  expect(revoked).toHaveBeenCalledExactlyOnceWith('t1')
})
