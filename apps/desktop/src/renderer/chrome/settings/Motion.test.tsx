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

it('names the star field’s switch, on its row and when read out, for what it does: keep the stars always', () => {
  const preferences: Preferences = defaultPreferences('1.0.0')
  const store = new Store({ runs: [], app: { version: '1.0.0' }, preferences } as unknown as Session, { state: 'idle' })
  const page = mount(<Motion store={store} />)
  expect(page.text()).toContain('始终显示星空')
  expect(page.said()).toContain('始终显示星空')
})

it('with the speed off, greys every animation’s switch in place, shown off, its tip saying the speed is off', () => {
  const preferences: Preferences = { ...defaultPreferences('1.0.0'), motion: 'off' }
  const store = new Store({ runs: [], app: { version: '1.0.0' }, preferences } as unknown as Session, { state: 'idle' })
  const effects = mount(<Motion store={store} />)
    .tagged('button')
    .filter((b) => b.role === 'switch' && b['aria-label'] !== '始终显示星空')
  expect(effects.length).toBeGreaterThan(0)
  for (const effect of effects) {
    expect(effect).toHaveProperty('disabled')
    expect(String(effect['aria-checked'])).toBe('false')
    expect(effect['data-tip']).toBe('动画速度已关闭')
  }
})
