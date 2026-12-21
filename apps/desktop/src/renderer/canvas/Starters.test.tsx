import type { Session } from '@picreation/kernel/shared/api'
import type { FirstRunInfo } from '@picreation/kernel/shared/firstRun'
import { expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { Starters } from './Starters'

// The page in a browser, which has no shell: the page's modules read the window and location at import. React checks
// the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

/** An empty project of an app that came with a sample board, on a page whose person holds `scopes`. */
function page(scopes: string[]) {
  vi.spyOn(api, 'firstRun').mockResolvedValue({ sampleBoard: true } as FirstRunInfo)
  const session = {
    document: { nodes: {}, edges: {} },
    runs: [],
    backend: { models: [], backends: [], runsOn: {} },
    contributions: { entries: [] },
    downloads: { downloads: [] },
    preferences: { keys: {} },
    principal: { scopes },
  }
  return new Store(session as unknown as Session, { state: 'idle' })
}

it.each([
  ['a person who may own projects', ['view', 'edit', 'run', 'own'], true],
  ['an editor of someone else’s projects, whom the kernel would refuse', ['view', 'edit', 'run'], false],
])('the starters offer the sample board only when it can open, as to %s', async (_, scopes, offered) => {
  const shown = mount(<Starters store={page(scopes)} pick={() => undefined} add={() => undefined} story={() => undefined} />)
  await shown.settle()
  expect(shown.said().some((name) => name.startsWith('添加'))).toBe(true)
  expect(shown.said().includes('打开示例项目')).toBe(offered)
})

it('the empty canvas of a page that may only look says it is empty and offers nothing to start', async () => {
  const shown = mount(<Starters store={page(['view'])} pick={() => undefined} add={() => undefined} story={() => undefined} />)
  await shown.settle()
  expect({ text: shown.text(), buttons: shown.said() }).toEqual({ text: '画布上还没有内容', buttons: [] })
})

it('offers a script-first path beside adding cards when the canvas can be edited', async () => {
  const story = vi.fn()
  const shown = mount(<Starters store={page(['view', 'edit', 'run'])} pick={() => undefined} add={() => undefined} story={story} />)
  await shown.settle()
  await shown.click('写剧本')
  expect(story).toHaveBeenCalledOnce()
})

it('opens storyboard, import and editing from an empty canvas without requiring a model', async () => {
  const pick = vi.fn()
  const store = page(['view', 'edit', 'run'])
  const shown = mount(<Starters store={store} pick={pick} add={() => undefined} story={() => undefined} />)
  await shown.settle()

  await shown.click('从分镜开始')
  expect(store.state.workspace).toBe('board')
  store.set({ workspace: 'canvas' })
  await shown.click('开始剪辑')
  expect(store.state.workspace).toBe('edit')
  await shown.click('导入图片或视频')
  expect(pick).toHaveBeenCalledWith(expect.objectContaining({ action: { do: 'import' } }))
  expect(shown.text()).toContain('剧本、分镜、素材和剪辑不需要模型。')
})
