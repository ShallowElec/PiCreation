import type { Session } from '@picreation/kernel/shared/api'
import { ROLES } from '@picreation/kernel/shared/auth'
import type { RequestedDownload } from '@picreation/kernel/shared/calls/worker'
import type { MemberInfo } from '@picreation/kernel/shared/gateway'
import { expect, it, vi } from 'vitest'
import { api } from '../../bridge'
import { mount } from '../../fakeDom'
import { gateway } from '../../gateway'
import { Store } from '../../store'
import { Members } from './Members'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { origin: 'https://gpu.example' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal(
    'EventSource',
    class {
      addEventListener() {}
      removeEventListener() {}
    },
  )
  vi.stubGlobal('fetch', () => Promise.resolve(new Response('{}')))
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
  expect(owner).toContain('本月显卡时长1 小时本月费用¥2.00排队任务2')
  expect(member).toContain('本月显卡时长2 小时本月费用¥4.00排队任务1')
})

it('lists a member’s requested download with its format, who asked and where from, and approves it through the worker', async () => {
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
  expect(page.text().split('下载请求')[1]).toContain('像素CKPT请求者小红')
  expect(page.text()).toContain('hub.example')
  await page.click('批准：这种格式可能含有可执行代码，会再确认一次')
  expect(calls).toHaveBeenCalledWith('downloadsApprove', ['r1'])
})
