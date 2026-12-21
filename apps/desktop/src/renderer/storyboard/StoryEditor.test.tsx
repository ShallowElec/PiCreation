import { expect, it, vi } from 'vitest'
import type { Session } from '@picreation/kernel/shared/api'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { StoryEditor } from './StoryEditor'

vi.hoisted(() => {
  vi.stubGlobal('window', {
    HTMLIFrameElement: class {},
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    confirm: () => true,
  })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
})

function page() {
  return new Store(
    {
      document: { nodes: {}, edges: {} },
      rev: 0,
      runs: [],
      principal: { name: '小林', kind: 'person', scopes: ['view', 'edit'] },
    } as unknown as Session,
    { state: 'idle' },
  )
}

it('starts with a private scene draft and the external Agent handoff', async () => {
  const shown = mount(<StoryEditor store={page()} onApply={async () => undefined} onClose={() => undefined} />)
  await shown.settle()
  const html = shown.text()

  expect(html).toContain('从故事开始')
  expect(html).toContain('按行拆镜')
  expect(html).toContain('复制给 Agent')
  expect(html).toContain('粘贴分镜表')
  expect(html).toContain('只会在你点击复制时进入剪贴板')
})

it('closes a newly opened draft when Escape is pressed in the script field', async () => {
  const close = vi.fn()
  const shown = mount(<StoryEditor store={page()} onApply={async () => undefined} onClose={close} />)

  await shown.fire('keydown', '从故事开始', { key: 'Escape', stopPropagation: () => undefined })

  expect(close).toHaveBeenCalledOnce()
})
