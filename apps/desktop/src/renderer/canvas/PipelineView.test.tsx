import type { Session } from '@picreation/kernel/shared/api'
import { IMAGE } from '@picreation/kernel/shared/image'
import { expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { PipelineView } from './PipelineView'

// The page in a browser: its modules read the window and location at import. React checks the window for a focused
// iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

it('the 流程 of an imported picture says it has none, rather than reading one forever', async () => {
  const params = { name: '导入', recipe: null, results: [{ asset: `${'a'.repeat(64)}.png`, width: 4, height: 3 }], current: 0, size: 320 }
  const session = {
    document: { nodes: { p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} },
    runs: [],
    backend: { models: [], backends: [], runsOn: {} },
    models: { models: [] },
    contributions: { entries: [] },
    principal: { scopes: ['view', 'edit'] },
  }
  const page = mount(<PipelineView store={new Store(session as unknown as Session, { state: 'idle' })} id="p" />)
  await page.settle()
  expect(page.text()).toBe('导入的图片没有生成参数，也就没有流程。')
})
