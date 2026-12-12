import type { Session } from '@picreation/kernel/shared/api'
import { expect, it, vi } from 'vitest'
import { mount } from '../../fakeDom'
import { Store } from '../../store'
import { Storage } from './Storage'

// React checks the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: 'gpu.example' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const ROOT = '/home/owner/.local/share/picreation/people/0123456789abcdef'

it('shows a person on a server where new projects go and the project open from 我的文件夹, with nothing of the server above it', () => {
  const session = {
    runs: [],
    app: { name: 'PiCreation', version: '1', projects: `${ROOT}/projects` },
    project: { name: '海报', dir: `${ROOT}/projects/海报` },
    preferences: {},
    principal: { scopes: ['view', 'edit', 'run', 'own'], root: ROOT },
    server: { name: '机房', role: 'member' },
  }
  const shown = mount(<Storage store={new Store(session as unknown as Session, { state: 'idle' })} />)
  expect([shown.text().includes('我的文件夹/projects/海报'), shown.text().includes('/home/owner')]).toEqual([true, false])
})
