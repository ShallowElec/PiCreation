import { beforeEach, expect, it, vi } from 'vitest'
import type { FeedbackView } from '@picreation/kernel/shared/calls/feedback'
import type { Session } from '@picreation/kernel/shared/api'
import { mount } from '../fakeDom'
import { beforeGeneration } from '../activity'
import { Store } from '../store'
import { FeedbackPrompt, FeedbackSettings } from './Feedback'

const reported = vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  return vi.fn()
})
vi.mock(import('../feedback'), () => ({ feedback: reported }))
vi.mock(import('../actions'), () => ({ failed: vi.fn() }))

const enabled: FeedbackView = {
  configured: true,
  enabled: true,
  kernel: true,
  crash: true,
  receipts: [{ id: '019bd1d4-d1a3-7000-8000-000000000001', at: 0, status: 'triaged', reply: '正在核对。' }],
}

const owner = () =>
  new Store(
    {
      document: { nodes: {}, edges: {} },
      runs: [],
      plugins: { plugins: [] },
      contributions: { entries: [] },
      preferences: {},
      principal: { scopes: ['view', 'own'] },
    } as unknown as Session,
    { state: 'idle' },
  )

beforeEach(() => reported.mockReset())

const firstChoice = (): FeedbackView => ({ configured: true, enabled: null, kernel: true, crash: true, receipts: [] })

it('shows a checked first-use choice without granting consent', async () => {
  reported.mockResolvedValue(firstChoice())
  const page = mount(<FeedbackPrompt store={owner()} />)
  await page.settle()
  expect(page.text()).toContain('自动发送故障诊断')
  expect(page.text()).toContain('内置 Agent 也可主动汇报问题类别，不含对话或工具内容')
  expect(reported).toHaveBeenCalledTimes(1)
  expect(reported).toHaveBeenLastCalledWith({ action: 'info' })
})

it('rejects every applicable first-use diagnostic category', async () => {
  reported.mockResolvedValue(firstChoice())
  const page = mount(<FeedbackPrompt store={owner()} />)
  await page.settle()
  await page.click('不分享')
  expect(reported).toHaveBeenLastCalledWith({ action: 'consent', enabled: false, kernel: false, crash: false })
})

it('allows a person to decline even when the preference cannot be stored', async () => {
  reported.mockResolvedValueOnce(firstChoice()).mockRejectedValueOnce(new Error('disk full'))
  const page = mount(<FeedbackPrompt store={owner()} />)
  await page.settle()
  await page.click('不分享')
  expect(page.text()).not.toContain('帮助改进 PiCreation')
})

it('confirms the checked first-use diagnostic categories', async () => {
  reported.mockResolvedValue(firstChoice())
  const page = mount(<FeedbackPrompt store={owner()} />)
  await page.settle()
  await page.click('确认选择')
  expect(reported).toHaveBeenLastCalledWith({ action: 'consent', enabled: true, kernel: true, crash: true })
})

it('explains missing feedback settings and keeps GitHub available', async () => {
  reported.mockResolvedValueOnce({ configured: false, enabled: null, receipts: [] } satisfies FeedbackView)
  const page = mount(<FeedbackSettings store={owner()} />)
  await page.settle()
  expect(page.text()).toContain('无法读取反馈设置')
  expect(page.text()).toContain('应用不会收集或发送诊断')
  expect(page.links().some((link) => link.href === 'https://github.com/ShallowElec/PiCreation/issues/new/choose')).toBe(true)
})

it('uses a safe GitHub fallback when an older server does not support feedback', async () => {
  reported.mockRejectedValueOnce(new Error('internal endpoint: /private/feedback'))
  const page = mount(<FeedbackSettings store={owner()} />)
  await page.settle()
  expect(page.text()).toContain('当前连接尚不支持应用内反馈')
  expect(page.text()).not.toContain('/private/feedback')
  expect(page.links().some((link) => link.href === 'https://github.com/ShallowElec/PiCreation/issues/new/choose')).toBe(true)
})

it('requires a preview before a manual feedback report is sent', async () => {
  reported.mockResolvedValueOnce(enabled).mockResolvedValueOnce({
    ...enabled,
    preview: { draft: '019bd1d4-d1a3-7000-8000-000000000002', json: '{"message":"导入图片后没有完成"}' },
  } satisfies FeedbackView)
  const page = mount(<FeedbackSettings store={owner()} />)
  await page.settle()
  await page.type('反馈内容', '导入图片后没有完成')
  await page.click('预览将发送的内容')
  expect(reported).toHaveBeenLastCalledWith({
    action: 'preview',
    type: 'bug',
    message: '导入图片后没有完成',
    logs: false,
    system: false,
    incident: false,
  })
  expect(page.text()).toContain('确认发送')
  reported.mockResolvedValueOnce(enabled)
  await page.click('确认发送')
  expect(reported).toHaveBeenLastCalledWith({ action: 'send', draft: '019bd1d4-d1a3-7000-8000-000000000002' })
  expect(page.text()).toContain('感谢你的分享')
  expect(page.text()).not.toContain('确认发送')
})

it('refreshes a receipt only when the person asks', async () => {
  reported.mockResolvedValue(enabled)
  const page = mount(<FeedbackSettings store={owner()} />)
  await page.settle()
  expect(reported).toHaveBeenCalledTimes(1)
  await page.click('刷新状态')
  expect(reported).toHaveBeenLastCalledWith({ action: 'refresh', id: enabled.receipts[0]!.id })
})

it('keeps the public feedback entry without querying a shared read-only page', () => {
  const store = owner()
  store.set({ principal: { ...store.state.principal, scopes: ['view'] } })
  const page = mount(<FeedbackSettings store={store} />)
  expect(reported).not.toHaveBeenCalled()
  expect(page.links().some((link) => link.href === 'https://github.com/ShallowElec/PiCreation/issues/new/choose')).toBe(true)
})

it('omits unavailable diagnostic categories from consent changes', async () => {
  reported.mockResolvedValueOnce({ ...enabled, kernel: undefined, crash: undefined })
  const page = mount(<FeedbackSettings store={owner()} />)
  await page.settle()
  expect(page.text()).not.toContain('内核和运行时')
  expect(page.text()).not.toContain('崩溃恢复报告')
})

it('requires a recovery report to be previewed before it can be sent', async () => {
  reported.mockResolvedValueOnce({ ...enabled, recovery: true }).mockResolvedValueOnce({
    ...enabled,
    recovery: true,
    preview: { draft: '019bd1d4-d1a3-7000-8000-000000000003', json: '{"kind":"crash"}' },
  })
  const page = mount(<FeedbackPrompt store={owner()} />)
  await page.settle()
  expect(page.text()).toContain('上次异常停止')
  await page.click('预览恢复报告')
  expect(reported).toHaveBeenLastCalledWith({ action: 'previewCrash' })
  expect(page.said()).toContain('确认发送')
})

it.each(['本次跳过', '不再询问', '确认并生成'])('makes the first generation optional and leaves counters off on %s', async (button) => {
  reported.mockResolvedValue({ ...enabled, enabled: false, activity: { usage: null, funnel: null } })
  const page = mount(<FeedbackPrompt store={owner()} />)
  await page.settle()
  expect(page.text()).not.toContain('分享匿名统计')
  let pending: Promise<void> | undefined
  await page.settle(() => {
    pending = beforeGeneration()
  })
  expect(page.text()).toContain('分享匿名统计')
  expect(page.text()).toContain('shitfind.com')
  expect(page.text()).not.toContain('版本号')
  expect(beforeGeneration()).toBe(pending)
  await page.click(button)
  await pending
  expect(page.text()).not.toContain('分享匿名统计')
  const changes = reported.mock.calls.filter(([command]) => command.action === 'activity')
  expect(changes).toEqual(button === '本次跳过' ? [] : [[{ action: 'activity', choices: { usage: false, funnel: false } }]])
})
