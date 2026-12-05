import type { Session } from '@picreation/kernel/shared/api'
import { ROLES } from '@picreation/kernel/shared/auth'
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
  }
  vi.spyOn(api, 'serverWorker').mockImplementation((name) => Promise.resolve(answers[name]))
  const session = {
    runs: [],
    contributions: { entries: [] },
    principal: { scopes: [...ROLES.owner] },
    server: { name: '机房', role: 'owner' },
  }
  const page = mount(<Members store={new Store(session as unknown as Session, { state: 'idle' })} />)
  await page.settle()
  const [owner, member] = page.text().split('小红')
  expect(owner).toContain('本月显卡时长1 小时本月费用¥2.00排队任务2')
  expect(member).toContain('本月显卡时长2 小时本月费用¥4.00排队任务1')
})
