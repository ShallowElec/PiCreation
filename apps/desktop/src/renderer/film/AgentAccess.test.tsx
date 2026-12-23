import { afterEach, expect, it, vi } from 'vitest'
import type { Session } from '@picreation/kernel/shared/api'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { AgentAccess } from './AgentAccess'

const agents = vi.hoisted(() => ({
  list: vi.fn(),
  label: vi.fn((scopes: readonly string[]) => (scopes.includes('run') ? '可生成' : '仅查看')),
}))

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
vi.mock('../chrome/settings/ExternalAgents', () => ({ listAgentTokens: agents.list, agentAccessLabel: agents.label }))

afterEach(() => agents.list.mockReset())

const store = (scopes: string[] = ['view', 'admin']) =>
  new Store(
    {
      document: { nodes: {}, edges: {} },
      runs: [],
      project: { name: '潮汐来信', dir: '' },
      principal: { scopes },
    } as unknown as Session,
    { state: 'idle' },
  )

it('reads authorized agents only after opening and never presents them as online', async () => {
  agents.list.mockResolvedValueOnce([
    { id: 'hidden-id', name: 'Claude Code', scopes: ['view'], expiresAt: null, lastUsedAt: 1 },
    { id: 'old-id', name: 'Codex', scopes: ['view', 'edit', 'run'], expiresAt: 0 },
  ])
  const current = store()
  const page = mount(<AgentAccess store={current} />)
  expect(page.text()).toContain('潮汐来信')
  expect(agents.list).not.toHaveBeenCalled()

  await page.click('外部 Agent')
  await vi.waitFor(() => expect(page.text()).toContain('Claude Code'))
  expect(agents.list).toHaveBeenCalledWith(false)
  expect(page.text()).toContain('仅查看')
  expect(page.text()).toContain('可生成')
  expect(page.text()).toContain('已授权')
  expect(page.text()).toContain('已过期')
  expect(page.text()).not.toContain('hidden-id')
  expect(page.text()).not.toContain('在线')

  await page.click('管理外部 Agent')
  expect(current.state.place).toEqual({ place: 'settings', section: 'external-agents', from: { place: 'canvas' } })
})

it('does not expose another person’s Agent principals', () => {
  const page = mount(<AgentAccess store={store(['view'])} />)
  expect(page.text()).not.toContain('外部 Agent')
  expect(agents.list).not.toHaveBeenCalled()
})

it('refreshes the visible grants on return from external agent settings', async () => {
  agents.list.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 'new', name: 'Codex', scopes: ['view'], expiresAt: null }])
  const current = store()
  const page = mount(<AgentAccess store={current} />)
  await page.click('外部 Agent')
  await page.click('管理外部 Agent')
  await page.settle(() => current.set({ place: { place: 'canvas' } }))
  expect(page.text()).toContain('Codex')
})

it('uses the current member account’s server list when that member has own access', async () => {
  agents.list.mockResolvedValueOnce([])
  const current = store(['view', 'own'])
  current.set({ server: { name: '创作服务器', role: 'member' } })
  const page = mount(<AgentAccess store={current} />)
  await page.click('外部 Agent')
  await vi.waitFor(() => expect(page.text()).toContain('没有已授权的外部 Agent'))
  expect(agents.list).toHaveBeenCalledWith(true)
})
