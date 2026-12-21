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

  expect(html).toContain('剧本与分镜')
  expect(html).toContain('按行拆分')
  expect(html).toContain('复制指令')
  expect(html).toContain('粘贴分镜表')
  expect(html).toContain('外部 Agent')
  expect(html).toContain('点击「复制指令」才会复制剧本')
})

it('closes a newly opened draft when Escape is pressed in the script field', async () => {
  const close = vi.fn()
  const shown = mount(<StoryEditor store={page()} onApply={async () => undefined} onClose={close} />)

  await shown.fire('keydown', '剧本与分镜', { key: 'Escape', stopPropagation: () => undefined })

  expect(close).toHaveBeenCalledOnce()
})

it('explains how to continue when the clipboard is unavailable', async () => {
  const shown = mount(<StoryEditor store={page()} onApply={async () => undefined} onClose={() => undefined} />)
  await shown.type('剧本', '潮水退去。')
  await shown.click('复制指令')
  expect(shown.text()).toContain('无法访问剪贴板，请手动复制剧本')
  expect(shown.valueOf('剧本')).toBe('潮水退去。')
})

it('accepts a sound cue without requiring a picture description', async () => {
  const apply = vi.fn().mockResolvedValue(undefined)
  const shown = mount(<StoryEditor store={page()} onApply={apply} onClose={() => undefined} />)
  await shown.type('剧本', '镜号\t声音\n3\t潮声')
  await shown.click('按行拆分')
  await shown.click('添加到画布')
  expect(apply).toHaveBeenCalledWith(
    expect.objectContaining({ shots: [expect.objectContaining({ number: '3', sound: '潮声', action: '' })] }),
  )
})
