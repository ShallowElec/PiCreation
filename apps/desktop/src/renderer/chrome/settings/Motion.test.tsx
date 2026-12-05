import type { Preferences, Session } from '@picreation/kernel/shared/api'
import { defaultPreferences } from '@picreation/kernel/shared/prefs'
import { expect, it, vi } from 'vitest'
import { mount } from '../../fakeDom'
import { Store } from '../../store'
import { Motion } from './Motion'

// The page's modules read the window at import; React checks it for a focused iframe on each commit.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

it.each([
  ['the old canvas', false, '星空背景'],
  ['the 2D canvas, where the stars show on their own when it is off', true, '星空背景：始终显示'],
])('names the star field’s switch, on its row and when read out, for what it does on %s', (_, canvas2d, name) => {
  const preferences: Preferences = { ...defaultPreferences('1.0.0'), canvas2d }
  const store = new Store({ runs: [], app: { version: '1.0.0' }, preferences } as unknown as Session, { state: 'idle' })
  const page = mount(<Motion store={store} />)
  expect(page.text()).toContain(name)
  expect(page.text().includes('始终显示')).toBe(canvas2d)
  expect(page.said()).toContain(name)
})
