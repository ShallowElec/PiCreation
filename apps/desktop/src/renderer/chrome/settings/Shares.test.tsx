import type { Session } from '@picreation/kernel/shared/api'
import { expect, it, vi } from 'vitest'
import { api } from '../../bridge'
import { mount } from '../../fakeDom'
import { Store } from '../../store'
import { ShareList } from './Shares'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: 'gpu.example', origin: 'https://gpu.example' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

it('tells someone a project was shared with that its owner keeps its share links, asking for none', async () => {
  const session = {
    runs: [],
    document: { nodes: {}, edges: {} },
    project: { name: '海边', dir: '', owner: '阿明' },
    llmSpent: [],
    preferences: {},
    principal: { scopes: ['view', 'own'] },
  }
  const list = vi.spyOn(api, 'listShares')
  const page = mount(<ShareList store={new Store(session as unknown as Session, { state: 'idle' })} />)
  await page.settle()
  expect([page.text(), list.mock.calls]).toEqual([expect.stringContaining('只有项目的主人阿明能查看、创建和撤销分享链接'), []])
})
